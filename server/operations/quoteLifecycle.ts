import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { auditLogs, inboundOrderRecords, organizations, quoteAttachmentPages, quoteAttachments, quoteLineItems, quoteListNotes, quotes, quoteWorkflowStates } from '@shared/schema';
import { DB_TO_WORKFLOW, getTransitionBlockReason, isValidTransition, transitionRequestSchema, workflowStateToDb } from '@shared/quoteWorkflow';
import { db, hasQuoteAttachmentPagesTable } from '../db';
import { cloneQuoteToDraft, getQuoteWorkflowState, isQuoteLockedFn } from '../routes/helpers/quoteWorkflow.helpers';
import { InboundOrdersRepository } from '../storage/inboundOrders.repo';
import { QuotesRepository } from '../storage/quotes.repo';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor as Actor, type StaffOperationTransaction as Tx } from './index';
import { internalQuoteRole, projectQuoteRow, quoteTarget } from './quotes';

const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export async function lifecycleQuote(a:Actor,id:string,tx?:Tx,tenantWide=false){
  const query=(tx??db).select().from(quotes).where(and(eq(quotes.organizationId,a.organizationId),eq(quotes.id,id),tenantWide||internalQuoteRole(a.organizationRole)?undefined:eq(quotes.userId,a.userId))).limit(1);
  const [q]=await(tx?query.for('update'):query);
  if(!q)throw new StaffOperationError(404,'Quote not found');
  return q;
}
export async function inboundQuoteEvidence(a:Actor,id:string,tx?:Tx){
  const query=(tx??db).select({id:inboundOrderRecords.id,status:inboundOrderRecords.status,updatedAt:inboundOrderRecords.updatedAt}).from(inboundOrderRecords).where(and(eq(inboundOrderRecords.organizationId,a.organizationId),eq(inboundOrderRecords.createdQuoteId,id))).orderBy(inboundOrderRecords.id);
  return tx?query.for('update'):query;
}
async function note(a:Actor,id:string,tx?:Tx){
  const query=(tx??db).select().from(quoteListNotes).where(and(eq(quoteListNotes.organizationId,a.organizationId),eq(quoteListNotes.quoteId,id)));
  return (await(tx?query.for('update'):query))[0]??null;
}
export const getListNote=defineStaffRead({id:'quotes.list_note', mcpRead: true,input:quoteTarget,description:'Read the tenant-scoped quote list annotation.',transports:[{method:'GET',path:'/api/quotes/:id/list-note'}],available:()=>true,authorize:()=>{},read:async(a,i)=>({listLabel:(await note(a,i.quoteId))?.listLabel||null})});
export const setListNote=defineStaffProtected({id:'quotes.set_list_note',version:'1',input:quoteTarget.extend({listLabel:z.string().nullable().optional()}),description:'Set or clear list flags, including on a locked quote.',effects:['Replace the quote list annotation and record its editor'],transports:[{method:'PUT',path:'/api/quotes/:id/list-note'}],available:()=>true,
  authorize:async(a,i,tx)=>{await lifecycleQuote(a,i.quoteId,tx,true);},
  async preview(a,i,tx){const q=await lifecycleQuote(a,i.quoteId,tx,true),before=await note(a,i.quoteId,tx);return {revision:digest([q.revision,before]),summary:`Update flags on quote ${q.quoteNumber}`,details:{quoteId:q.id,before:before?.listLabel??null,after:i.listLabel||null}};},
  async execute(a,i,tx){const values={listLabel:i.listLabel||null,updatedAt:new Date(),updatedByUserId:a.userId};await tx.insert(quoteListNotes).values({organizationId:a.organizationId,quoteId:i.quoteId,...values}).onConflictDoUpdate({target:[quoteListNotes.organizationId,quoteListNotes.quoteId],set:values});return {success:true,listLabel:values.listLabel};},
});

async function copyEvidence(a:Actor,id:string,art:boolean,tx?:Tx){
  const q=await lifecycleQuote(a,id,tx),ex=tx??db;
  const l=ex.select().from(quoteLineItems).where(eq(quoteLineItems.quoteId,id)).orderBy(quoteLineItems.id);
  const lines=await(tx?l.for('update'):l);
  const f=ex.select().from(quoteAttachments).where(and(eq(quoteAttachments.organizationId,a.organizationId),eq(quoteAttachments.quoteId,id))).orderBy(quoteAttachments.id);
  const files=art?await(tx?f.for('update'):f):[];
  const p=ex.select().from(quoteAttachmentPages).where(and(eq(quoteAttachmentPages.organizationId,a.organizationId),inArray(quoteAttachmentPages.attachmentId,files.map(r=>r.id)))).orderBy(quoteAttachmentPages.id);
  const pages=files.length&&hasQuoteAttachmentPagesTable()?await(tx?p.for('update'):p):[];
  return {q,revision:digest([q,lines,files,pages]),details:{quoteId:id,owner:q.userId,number:q.quoteNumber,status:q.status,total:q.totalPrice,lines:lines.map(l=>({id:l.id,name:l.productName,quantity:l.quantity,price:l.linePrice})),artwork:files.map(f=>({id:f.id,name:f.fileName})),pageCount:pages.length}};
}
export function copyQuoteOperation(revise:boolean){
  const verb=revise?'revise':'duplicate';
  return defineStaffProtected({id:`quotes.${verb}`,version:'1',input:revise?quoteTarget:quoteTarget.extend({mode:z.enum(['quote_only','quote_with_artwork'])}),transports:[{method:'POST',path:`/api/quotes/:id/${verb}`}],available:()=>true,
    description:`${revise?'Revise an approved or converted':'Duplicate a'} quote as a new draft.`,effects:['Allocate a quote number and copy the source header and lines','Copy selected artwork references and pages without external file operations','Audit both the source and the new quote'],
    async authorize(a,i,tx){const q=await lifecycleQuote(a,i.quoteId,tx);if(revise&&q.status!=='active'&&!q.convertedToOrderId)throw new StaffOperationError(409,'Only approved or converted quotes can be revised.');},
    async preview(a,i,tx){const copy=await copyEvidence(a,i.quoteId,revise||('mode'in i&&i.mode==='quote_with_artwork'),tx);return {revision:copy.revision,summary:`${verb} quote ${copy.q.quoteNumber} as draft`,details:copy.details};},
    execute:(a,i,tx)=>cloneQuoteToDraft({tx,organizationId:a.organizationId,userId:a.userId,userName:a.email??'Unknown',sourceQuoteId:i.quoteId,isInternalUser:internalQuoteRole(a.organizationRole),operation:verb,includeArtwork:revise||('mode'in i&&i.mode==='quote_with_artwork')}),
  });
}

// These native foreign keys either cascade or become NULL on quote deletion.
// Bind the affected rows without placing internal notes, mail or intake payloads in review cards.
async function deletionReferences(id:string,tx?:Tx){
  const references=[['quote_internal_notes','quote_id'],['quote_email_queue','quote_id'],['orders','quote_id'],['order_attachments','quote_id'],['portal_follow_up_items','related_quote_id'],['assistant_quote_intake_sessions','quote_id'],['assistant_order_intake_sessions','quote_id'],['inbound_order_records','matched_quote_id']] as const;
  const affected=[];
  for(const [table,column] of references){
    // Table and column identifiers are fixed by the contract, never by input.
    const records=await(tx??db).execute(sql`select id, md5(to_jsonb(r)::text) as fingerprint from ${sql.identifier(table)} r where ${sql.identifier(column)}=${id} order by id ${tx?sql`for update`:sql``}`);
    affected.push({table,count:records.rows.length,fingerprint:digest(records.rows)});
  }
  return affected;
}
export const deleteQuoteOperation=defineStaffProtected({id:'quotes.delete',version:'1',input:quoteTarget,description:'Delete an editable quote within native creator scope.',effects:['Remove the quote and dependent lines, notes, workflow and artwork references','Unlink related records and update the approval count'],transports:[{method:'DELETE',path:'/api/quotes/:id'}],available:()=>true,
  async authorize(a,i,tx){const q=await lifecycleQuote(a,i.quoteId,tx);if(isQuoteLockedFn(q))throw new StaffOperationError(409,'Quote is locked');},
  async authorizeReceipt(a,_i,_tx,details){if(!internalQuoteRole(a.organizationRole)&&details.owner!==a.userId)throw new StaffOperationError(404,'Quote not found');},
  async preview(a,i,tx){const e=await copyEvidence(a,i.quoteId,true,tx),n=await note(a,i.quoteId,tx),inbound=await inboundQuoteEvidence(a,i.quoteId,tx);const workflow=await(tx??db).select().from(quoteWorkflowStates).where(eq(quoteWorkflowStates.quoteId,i.quoteId));const references=await deletionReferences(i.quoteId,tx);return {summary:`Delete quote ${e.q.quoteNumber}`,revision:digest([e.revision,n,workflow,inbound,references]),details:{...e.details,listLabel:n?.listLabel??null,linkedInbound:inbound,workflow:workflow.map(w=>w.status),dependentRecords:references.filter(r=>r.count).map(({table,count})=>({table,count}))}};},
  async execute(a,i,tx){await new QuotesRepository(tx).deleteQuote(a.organizationId,i.quoteId);return {success:true};},
});

const transitionInput=quoteTarget.merge(transitionRequestSchema).strict();
async function transition(a:Actor,i:z.output<typeof transitionInput>,tx?:Tx){
  if(tx)await new InboundOrdersRepository(tx as unknown as typeof db).lockQuoteLinkage(a.organizationId);
  const q=await lifecycleQuote(a,i.quoteId,tx,true),from=getQuoteWorkflowState(q);
  if(q.conversionManifest && !q.convertedToOrderId)throw new StaffOperationError(409,'Conversion has started. Convert remaining lines from the saved quote.');
  const orgQuery=(tx??db).select({settings:organizations.settings}).from(organizations).where(eq(organizations.id,a.organizationId));
  const [org]=await(tx?orgQuery.for('share'):orgQuery);
  const requireApproval=!!(org?.settings as any)?.preferences?.quotes?.requireApproval;
  if(i.toState==='approved'&&!internalQuoteRole(a.organizationRole))throw new StaffOperationError(403,'You do not have permission to approve quotes.');
  if(requireApproval&&from==='draft'&&i.toState==='sent')throw new StaffOperationError(403,'Quote approval is required before sending.');
  if(!isValidTransition(from,i.toState))throw new StaffOperationError(403,getTransitionBlockReason(from,i.toState)??'Invalid transition');
  if(from==='expired'&&!i.overrideExpired)throw new StaffOperationError(403,'This quote has expired. Set overrideExpired=true to proceed.');
  const status=workflowStateToDb(i.toState);return {q,from,status,requireApproval};
}
export const transitionQuote=defineStaffProtected({id:'quotes.transition',version:'1',input:transitionInput,available:()=>true,description:'Apply the native quote workflow transition. This changes status, not email delivery.',effects:['Change quote status','Complete applicable linked inbound records','Record the status timeline and stage approval-count events'],transports:[{method:'POST',path:'/api/quotes/:id/transition'}],authorize:async(a,i,tx)=>{await transition(a,i,tx);},authorizeReceipt:async(a,i,tx)=>{await lifecycleQuote(a,i.quoteId,tx,true);},
  async preview(a,i,tx){const {q,from,requireApproval}=await transition(a,i,tx);return {revision:String(q.revision),summary:`Change quote ${q.quoteNumber} from ${from} to ${i.toState}`,details:{from,...i,requireApproval,inbound:await inboundQuoteEvidence(a,i.quoteId,tx)}};},
  async execute(a,i,tx){const {q,from,status}=await transition(a,i,tx);const quote=await new QuotesRepository(tx).updateQuote(a.organizationId,q.id,{status:status as any});
    if(status!=='draft')await new InboundOrdersRepository(tx as unknown as typeof db).markLinkedQuoteCompleted({organizationId:a.organizationId,quoteId:q.id,actorUserId:a.userId,quoteStatus:status,completionSource:'quote_status'});
    await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,userName:a.email,actionType:'UPDATE',entityType:'quote',entityId:q.id,entityName:String(q.quoteNumber),description:`Changed status from ${DB_TO_WORKFLOW[q.status]} to ${i.toState}${i.reason?': '+i.reason:''}`,oldValues:{status:q.status},newValues:{status}});
    return {success:true,data:{quote:projectQuoteRow(quote),previousState:from,newState:i.toState,newDbStatus:status}};},
});
