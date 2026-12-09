import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { customerContacts, customerContactLinks, customers, customerStatementSnapshots, invoices, orders } from '@shared/schema';
import { normalizeExplicitInvoiceRecipientEmails } from '@shared/invoiceEmailRecipients';
import { db } from '../db';
import { customerStatementPdfFilename, generateCustomerStatementPdfBytes } from '../lib/customerStatementPdf';
import { getCustomerStatement, getCustomerStatementRecipients } from '../services/customerStatement.service';
import { canonicalInvoiceCustomerId } from '../services/invoiceCustomerProjection';
import { enqueueCustomerStatementEmailDelivery } from '../services/invoiceBulkEmailQueue.service';
import { defineStaffRead, defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction, type StaffOperationRegistry } from './index';
import { fingerprint } from './readEvidence';

const path = '/api/customers/:id/current-statement';
const target = z.object({customerId:z.string().min(1).max(128)}).strict();
const email = z.string().trim().max(320).email();
const compose = target.extend({recipientEmails:z.array(email).min(1).max(20), selectedContactIds:z.array(z.string().min(1).max(128)).max(100).default([]), manualRecipientEmails:z.array(email).max(20).default([]), subject:z.string().trim().min(1).max(250), message:z.string().trim().min(1).max(10000), idempotencyKey:z.string().trim().min(8).max(200)});
const digest = (bytes:Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const pdfLink = (id:string, sha:string) => `/api/customers/${encodeURIComponent(id)}/current-statement/pdf?sha256=${sha}`;
const scope = (a:StaffOperationActor,i:{customerId:string}) => ({organizationId:a.organizationId,customerId:i.customerId});
const policy = {available:()=>true, async authorize(a:StaffOperationActor,i:{customerId:string},tx?:StaffOperationTransaction) {
  const [row]=await (tx??db).select({id:customers.id}).from(customers).where(and(eq(customers.organizationId,a.organizationId),eq(customers.id,i.customerId)));
  if (!row) throw new StaffOperationError(404,'Customer not found');
}};

async function prepare(a:StaffOperationActor,i:z.output<typeof compose>,tx:StaffOperationTransaction) {
  const scoped=scope(a,i);
  const statement=await getCustomerStatement(scoped,tx);
  const ids=[...new Set([...statement.openItems,...statement.recentPayments].map(row=>row.invoiceId))].sort();
  const rows=ids.length ? await tx.select({id:invoices.id,orderId:invoices.orderId,version:invoices.invoiceVersion}).from(invoices).where(and(eq(invoices.organizationId,a.organizationId),inArray(invoices.id,ids))).orderBy(invoices.id).for('share') : [];
  const orderIds=rows.flatMap(row=>row.orderId?[row.orderId]:[]);
  if(orderIds.length) await tx.select({id:orders.id}).from(orders).where(and(eq(orders.organizationId,a.organizationId),inArray(orders.id,orderIds))).orderBy(orders.id).for('share');
  const owners=ids.length ? await tx.select({owner:canonicalInvoiceCustomerId}).from(invoices).leftJoin(orders,and(eq(orders.organizationId,a.organizationId),eq(orders.id,invoices.orderId))).where(and(eq(invoices.organizationId,a.organizationId),inArray(invoices.id,ids))) : [];
  if(owners.length!==ids.length || owners.some(row=>row.owner!==i.customerId)) throw new StaffOperationError(409,'Invoice ownership changed. Review a new statement.');
  if(i.selectedContactIds.length) await tx.select({id:customerContacts.id}).from(customerContactLinks).innerJoin(customerContacts,eq(customerContacts.id,customerContactLinks.contactId)).where(and(eq(customerContactLinks.organizationId,a.organizationId),eq(customerContactLinks.customerId,i.customerId),eq(customerContacts.organizationId,a.organizationId),inArray(customerContacts.id,i.selectedContactIds))).orderBy(customerContacts.id).for('share');
  const choices=await getCustomerStatementRecipients(scoped,tx);
  const normalize=(emails:string[])=>emails.length?normalizeExplicitInvoiceRecipientEmails(emails).map(e=>e.toLowerCase()).sort():[];
  const manual=normalize(i.manualRecipientEmails), recipients=normalize(i.recipientEmails);
  const selected=choices.filter(c=>c.contactId?i.selectedContactIds.includes(c.contactId):recipients.includes(c.email.toLowerCase()));
  if(i.selectedContactIds.some(id=>!selected.some(c=>c.contactId===id)) || fingerprint(normalize([...manual,...selected.map(c=>c.email)]))!==fingerprint(recipients)) throw new StaffOperationError(409,'Recipient selection changed. Review current statement recipients.');
  const bytes=Buffer.from(await generateCustomerStatementPdfBytes(statement)),sha=digest(bytes);
  const revision=fingerprint([a.organizationId,a.userId,i,statement,rows,selected,sha]);
  const details={customerId:i.customerId,customer:statement.customer.companyName,statementDate:statement.statementDate,amountDueCents:statement.summary.amountDueCents,invoiceCount:ids.length,recipients,manualRecipients:manual,subject:i.subject,message:i.message,pdfSha256:sha,pdf:pdfLink(i.customerId,sha)};
  return {statement,bytes,revision,details};
}

export function registerStatementOperations(registry:StaffOperationRegistry) {
  const nativePdf=new WeakMap<object,Buffer>();
  const get=(suffix:string)=>[{method:'GET' as const,path:path+suffix}];
  registry.register(defineStaffRead({...policy,id:'statements.current',description:'Read the customer current A/R statement and aging report.',input:target,transports:get(''),read:(a,i)=>getCustomerStatement(scope(a,i))}));
  registry.register(defineStaffRead({...policy,id:'statements.recipients',description:'List active statement recipients and billing defaults.',input:target,transports:get('/recipients'),read:(a,i)=>getCustomerStatementRecipients(scope(a,i))}));
  registry.register(defineStaffRead({...policy,id:'statements.pdf',description:'Get the authenticated PDF for this exact statement.',input:target.extend({sha256:z.string().regex(/^[a-f0-9]{64}$/).optional()}),transports:get('/pdf'),read:async(a,i)=>{
    const statement=await getCustomerStatement(scope(a,i)), bytes=Buffer.from(await generateCustomerStatementPdfBytes(statement)),sha=digest(bytes);
    if(i.sha256 && i.sha256!==sha) throw new StaffOperationError(409,'Statement PDF has changed. Review the current statement.');
    const result={filename:customerStatementPdfFilename(statement),contentType:'application/pdf',href:pdfLink(i.customerId,sha),sha256:sha};
    nativePdf.set(result,bytes); return result;
  }}));
  registry.register(defineStaffRead({...policy,id:'statements.emailDraft',description:'Prepare the native statement email compose text.',input:target,transports:get('/email-draft'),read:async(a,i)=>{
    const statement=await getCustomerStatement(scope(a,i));
    return {subject:`Statement from ${statement.organization.companyName}`,message:`Hello,\n\nAttached is your current account statement as of ${statement.statementDate}.\n\nBalance Due: $${(statement.summary.amountDueCents/100).toFixed(2)}\n\nThank you,\n${statement.organization.companyName}`};
  }}));
  const reviewed=new WeakMap<StaffOperationTransaction,{key:string;prepared:Awaited<ReturnType<typeof prepare>>}>();
  const key=(a:StaffOperationActor,i:z.output<typeof compose>)=>fingerprint([a.organizationId,a.userId,i]);
  registry.register(defineStaffProtected({...policy,id:'statements.queueEmail',description:'Queue the exact customer statement PDF and reviewed message for explicitly selected recipients.',version:'1',effects:['Freeze the reviewed statement PDF and enqueue durable email delivery jobs.'],input:compose,transports:[{method:'POST',path:path+'/email'}],preview:async(a,i,tx)=>{
    const p=tx?await prepare(a,i,tx):await db.transaction(t=>prepare(a,i,t));
    if(tx) reviewed.set(tx,{key:key(a,i),prepared:p});
    return {summary:`Queue ${p.details.customer} statement email to ${p.details.recipients.join(', ')}.`,revision:p.revision,details:p.details};
  },execute:async(a,i,tx)=>{
    const cached=reviewed.get(tx); reviewed.delete(tx);
    const p=cached?.key===key(a,i)?cached.prepared:await prepare(a,i,tx);
    const rawKey=`statement:${i.customerId}:${i.idempotencyKey}`;
    // The canonical campaign key uses at most 220 characters. Preserve the full
    // identity instead of letting long, distinct request keys share a campaign.
    const idempotencyKey=rawKey.length<=220?rawKey:`statement-hash:${fingerprint([i.customerId,i.idempotencyKey])}`;
    const condition=and(eq(customerStatementSnapshots.organizationId,a.organizationId),eq(customerStatementSnapshots.customerId,i.customerId),eq(customerStatementSnapshots.idempotencyKey,idempotencyKey));
    const [inserted]=await tx.insert(customerStatementSnapshots).values({...scope(a,i),idempotencyKey,statementDate:p.statement.statementDate,payload:{...p.statement,reviewRevision:p.revision},pdfBytes:p.bytes,createdByUserId:a.userId}).onConflictDoNothing().returning();
    const snapshot=inserted??(await tx.select().from(customerStatementSnapshots).where(condition))[0];
    if(!snapshot || (snapshot.payload as any).reviewRevision!==p.revision || !snapshot.pdfBytes || !Buffer.from(snapshot.pdfBytes).equals(p.bytes)) throw new StaffOperationError(409,'Statement delivery key already used for a different review.');
    const queue=await enqueueCustomerStatementEmailDelivery({...i,organizationId:a.organizationId,statementSnapshotId:snapshot.id,createdByUserId:a.userId,recipientEmails:p.details.recipients,manualRecipientEmails:p.details.manualRecipients,idempotencyKey},tx);
    return {...queue,statementSnapshotId:snapshot.id,status:queue.queued?'queued':'already_queued'};
  }}));
  return (result:object)=>{const bytes=nativePdf.get(result); if(!bytes) throw new Error('Invalid statement PDF'); nativePdf.delete(result); return bytes;};
}
