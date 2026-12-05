import {and,eq,inArray,sql} from 'drizzle-orm';
import {z} from 'zod';
import {customers,customerContacts,customerContactLinks,customerContactImportBatches as batches,customerContactImportCompanyRecords as companies,customerContactImportContactRecords as contacts,customerContactImportRelationshipRecords as relationships,externalIdentityMappings} from '@shared/schema';
import {db} from '../db';
import {CustomerContactMigrationService,firstCandidateId,isFinalizedCustomerContactBatch} from '../services/customerContactMigration/service';
import {defineStaffProtected,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction as Tx} from './index';
import {fingerprint} from './readEvidence';
import {platformAudit} from './platformProvisioning';

const id=z.string().min(1),target=z.object({organizationId:id,batchId:id}).strict();
export const migrationDecisionBody=z.object({organizationId:id,recordType:z.enum(['company','contact']),recordId:id,
  action:z.enum(['accept_proposed','choose_existing','create_new','select_staged','consolidate_staged','link_company','ignore']),selectedEntityId:id.optional(),selectedEntityIds:z.array(id).optional()}).strict();
const decision=migrationDecisionBody.extend({batchId:id}),finalization=target.extend({allowUnresolvedSkips:z.boolean().optional()});
type Decision=z.infer<typeof decision>;type Target=z.infer<typeof target>;type Finalize=z.infer<typeof finalization>;
type Actor=Pick<StaffOperationActor,'userId'|'email'|'ipAddress'|'userAgent'>;
const invalid=()=>new StaffOperationError(409,'Migration target changed or is outside the selected organization and batch.');
const companyFields=new Set('companyName email phone billingStreet1 billingStreet2 billingCity billingState billingPostalCode billingCountry shippingStreet1 shippingStreet2 shippingCity shippingState shippingPostalCode shippingCountry isTaxExempt taxExemptReason currentBalance externalAccountingId syncStatus syncedAt notes'.split(' '));
const contactFields=new Set('firstName lastName title email phone mobile street1 street2 city state postalCode flags'.split(' '));

async function reviewedTarget(i:Target,tx:Tx,d?:Decision){
  const [batch]=await tx.select({id:batches.id,status:batches.status}).from(batches).where(and(eq(batches.organizationId,i.organizationId),eq(batches.id,i.batchId))).for('update');
  if(!batch)throw new StaffOperationError(404,'Migration batch not found.');
  const service=new CustomerContactMigrationService(tx),data=await service.getBatch(i.organizationId,i.batchId);if(!data)throw invalid();
  const customerIds=new Set<string>(),contactIds=new Set<string>(),linkIds=new Set<string>();
  let selectedTarget:{id:string;type:'customer'|'contact';name:string}|undefined;
  const add=(set:Set<string>,value:string|null|undefined)=>{if(value)set.add(value);};
  const companyRefs=new Set(data.companyRows.map(r=>r.id)),contactRefs=new Set(data.contactRows.map(r=>r.id));
  for(const r of data.companyRows){add(customerIds,r.selectedCustomerId);if(Object.keys(r.proposedChangesJson??{}).some(k=>!companyFields.has(k)))throw invalid();}
  for(const r of data.contactRows){add(customerIds,r.selectedCustomerId);add(contactIds,r.selectedContactId);if(Object.keys(r.proposedChangesJson??{}).some(k=>!contactFields.has(k)))throw invalid();}
  for(const r of data.relationshipRows){add(customerIds,r.selectedCustomerId);add(contactIds,r.selectedContactId);add(linkIds,r.selectedLinkId);
    if((r.companyRecordId&&!companyRefs.has(r.companyRecordId))||(r.contactRecordId&&!contactRefs.has(r.contactRecordId)))throw invalid();}
  if(d){
    if(!['needs_review','ready_to_finalize','completed_with_exceptions'].includes(batch.status)||isFinalizedCustomerContactBatch(data.batch))throw invalid();
    const row=(d.recordType==='company'?data.companyRows:data.contactRows).find(r=>r.id===d.recordId);if(!row)throw invalid();
    if(['choose_existing','link_company','accept_proposed'].includes(d.action)){
      if(d.action==='link_company'&&d.recordType!=='contact')throw invalid();
      const candidate=d.selectedEntityId??(d.action==='accept_proposed'?firstCandidateId(row):undefined);
      if(!candidate||typeof candidate!=='string')throw invalid();
      if(d.recordType==='company'||d.action==='link_company'){
        const [row]=await tx.select({id:customers.id,name:customers.companyName}).from(customers).where(and(eq(customers.organizationId,i.organizationId),eq(customers.id,candidate)));
        if(!row)throw invalid();selectedTarget={...row,type:'customer'};
      }else{const [row]=await tx.select({id:customerContacts.id,first:customerContacts.firstName,last:customerContacts.lastName}).from(customerContacts).where(and(eq(customerContacts.organizationId,i.organizationId),eq(customerContacts.id,candidate)));
        if(!row)throw invalid();selectedTarget={id:row.id,name:[row.first,row.last].filter(Boolean).join(' '),type:'contact'};}
    }else if(['select_staged','consolidate_staged'].includes(d.action)){
      if(d.recordType!=='company')throw invalid();
      const keys=new Set([...(d.selectedEntityIds??[]),...(d.selectedEntityId??'').split(',')].map(k=>k.trim()).filter(Boolean));
      const selected=new Set<string>();
      for(const key of keys){const rows=data.companyRows.filter(r=>[r.id,r.sourceRecordId,r.quickBooksCustomerId,(r.normalizedJson as {quickBooksCustomerId?:string})?.quickBooksCustomerId,(r.rawJson as {Id?:string})?.Id].some(ref=>ref===key));
        if(rows.length!==1)throw invalid();selected.add(rows[0].id);}
      if(selected.size!==keys.size||selected.size<(d.action==='consolidate_staged'?2:1))throw invalid();
    }
  }
  const verify=async(table:typeof customers|typeof customerContacts|typeof customerContactLinks,ids:Set<string>)=>{
    if(!ids.size)return;const rows=await tx.select({id:table.id}).from(table).where(and(eq(table.organizationId,i.organizationId),inArray(table.id,[...ids])));if(rows.length!==ids.size)throw invalid();};
  await verify(customers,customerIds);await verify(customerContacts,contactIds);await verify(customerContactLinks,linkIds);
  // The legacy writer also walks dependents by batch id. Reject an inconsistent graph rather than omit those rows from review.
  for(const table of [companies,contacts,relationships]){const [wrong]=await tx.select({id:table.id}).from(table).where(and(eq(table.batchId,i.batchId),sql`${table.organizationId} is distinct from ${i.organizationId}`)).limit(1);if(wrong)throw invalid();}
  // Include destination versions: primary-link changes and external identity upserts can affect rows other than the selected person.
  const revisions=[];for(const table of [customers,customerContacts,customerContactLinks,externalIdentityMappings]){
    const [r]=await tx.select({revision:sql<string>`encode(sha256(convert_to(coalesce(string_agg(${table.id}::text || ':' || xmin::text, ',' order by ${table.id}), ''),'UTF8')), 'hex')`}).from(table).where(eq(table.organizationId,i.organizationId));revisions.push(r.revision);}
  const rowHashes=[data.companyRows,data.contactRows,data.relationshipRows].map(rows=>rows.map(row=>[row.id,fingerprint(row,4_000_000)]).sort(([a],[b])=>a.localeCompare(b)));
  return {service,details:{organizationId:i.organizationId,batchId:i.batchId,status:batch.status,counts:data.finalizePreview,...(selectedTarget&&{selectedTarget})},revision:fingerprint([data.batch,rowHashes,revisions],8_000_000)};
}
export async function reviewPlatformMigration(a:Actor,i:Decision,tx:Tx){const {service}=await reviewedTarget(i,tx,i);
  await service.applyReviewDecision({...i,actorUserId:a.userId});await platformAudit(tx,a,'customer_contact_migration.review_decision',i.organizationId,{batchId:i.batchId,recordType:i.recordType,recordId:i.recordId,decision:i.action,selectedEntityId:i.selectedEntityId,selectedEntityIds:i.selectedEntityIds});
  return service.getBatch(i.organizationId,i.batchId);}
export async function finalizePlatformMigration(a:Actor,i:Finalize,phrase:string,tx:Tx){if(phrase!=='FINALIZE')throw new StaffOperationError(400,'Explicit FINALIZE confirmation required.');const {service}=await reviewedTarget(i,tx);
  const result=await service.finalizeBatch(i.organizationId,i.batchId,a.userId,phrase,i.allowUnresolvedSkips===true);await platformAudit(tx,a,'customer_contact_migration.batch_finalized',i.organizationId,{batchId:i.batchId,counts:result.counts});return result;}
const available=async(a:StaffOperationActor,tx?:Tx)=>(await a.platformSession?.(a,'operator',false,tx))===true;
async function auth(a:StaffOperationActor,step:boolean,tx?:Tx){if(!await available(a,tx))throw new StaffOperationError(404,'Not Found');if(step&&!await a.platformSession?.(a,'operator',true,tx))throw new StaffOperationError(401,'STEP_UP_REQUIRED');}
async function receipt(a:StaffOperationActor,i:Decision|Finalize,tx?:Tx){
  const finalizing=!('recordId' in i);await auth(a,finalizing,tx);const store=tx??db;
  const [batch]=await store.select({id:batches.id}).from(batches).where(and(eq(batches.organizationId,i.organizationId),eq(batches.id,i.batchId))).limit(1);
  if(!batch)throw new StaffOperationError(404,'Batch unavailable');
  if('recordId' in i){const table=i.recordType==='company'?companies:contacts;const [row]=await store.select({id:table.id}).from(table).where(and(eq(table.organizationId,i.organizationId),eq(table.batchId,i.batchId),eq(table.id,i.recordId))).limit(1);if(!row)throw invalid();}
  await auth(a,finalizing,tx);
}
async function preview(a:StaffOperationActor,i:Finalize|Decision,tx?:Tx){const d='recordType'in i?i:undefined;
  const inspect=(t:Tx)=>reviewedTarget(i,t,d);const r=await (tx?inspect(tx):db.transaction(inspect,{isolationLevel:'repeatable read'}));await auth(a,!d,tx);
  if(!d&&r.details.counts.remainingUnresolved>0&&!('allowUnresolvedSkips'in i&&i.allowUnresolvedSkips))throw new StaffOperationError(409,'Resolve remaining exceptions or explicitly approve unresolved skips.');
  return {details:{...r.details,selection:i},revision:fingerprint([r.revision,i]),summary:d?'Apply the selected migration review decision.':'Finalize the selected migration batch.'};}
export const platformReviewDecision=defineStaffProtected({id:'platform.migrations.review',version:'1',available,input:decision,
  transports:[{method:'POST',path:'/api/platform/customer-contact-migrations/:batchId/review-decision'}],description:'Apply a reviewed decision to a scoped staged company or contact.',effects:['Update staged review records, dependent relationships and batch summary; audit the decision.'],
  authorize:(a,_i,tx)=>auth(a,false,tx),authorizeReceipt:receipt,preview,async execute(a,i,tx){await auth(a,false,tx);await reviewPlatformMigration(a,i,tx);await auth(a,false,tx);return {batchId:i.batchId};}});
export const platformFinalizeMigration=defineStaffProtected({id:'platform.migrations.finalize',version:'1',available,input:finalization,
  transports:[{method:'POST',path:'/api/platform/customer-contact-migrations/:batchId/finalize'}],description:'Finalize the reviewed migration batch after a browser step-up and typed confirmation.',effects:['Apply the reviewed customer, contact, relationship and identity changes, optionally skip unresolved records, finalize batch and audit.'],
  humanChallenge:{kind:'type_phrase',phrase:'FINALIZE'},authorize:(a,_i,tx)=>auth(a,true,tx),authorizeReceipt:receipt,preview,async execute(a,i,tx){await auth(a,true,tx);const r=await finalizePlatformMigration(a,i,'FINALIZE',tx);await auth(a,true,tx);return {counts:r.counts};}});
