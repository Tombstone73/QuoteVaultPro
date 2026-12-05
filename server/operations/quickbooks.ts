import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { accountingSyncJobs as jobs, invoices, payments, userOrganizations, users, organizations } from '@shared/schema';
import { paymentMethodFilterDefinitions, type PaymentMethodFilter } from '@shared/paymentMethodCatalog';
import { db } from '../db';
import * as queue from '../services/quickbooksSyncQueueWorker';
import * as qb from '../quickbooksService';
import * as worker from '../workers/syncProcessor';
import { afterOperationalCommit } from '../services/operationalDependencyEvents';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationRegistry, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

const base = '/api/integrations/quickbooks';
const empty = z.object({}).strict();
const key = z.string().trim().min(1).max(160);
const items = z.object({ items: z.array(z.object({ id: key, resourceType: z.enum(['invoice','payment']) }).strict()).min(1).max(100) }).strict();
const route = (method:'GET'|'POST', path:string) => [{method,path:base+path}];
type Actor = StaffOperationActor;
type Tx = StaffOperationTransaction;

function policy(developer:boolean) {
  return { authorize: () => {}, available: async (a:Actor, tx?:Tx) => {
    if (!developer && !['admin','owner'].includes(a.organizationRole ?? '')) return false;
    const [row] = await (tx ?? db).select({role:userOrganizations.role,developer:users.isPlatformDeveloper}).from(userOrganizations)
      .innerJoin(users,eq(users.id,userOrganizations.userId)).innerJoin(organizations,eq(organizations.id,userOrganizations.organizationId))
      .where(and(eq(userOrganizations.userId,a.userId),eq(userOrganizations.organizationId,a.organizationId),eq(userOrganizations.isActive,true),eq(users.accountType,'INTERNAL_USER'),
        eq(organizations.isArchived,false),eq(organizations.deleteState,'active'))).limit(1);
    return developer ? row?.developer === true : ['admin','owner'].includes(row?.role ?? '');
  }};
}
export const qbAdmin = policy(false);
const dev = policy(true);
const jobColumns = {id:jobs.id,resourceType:jobs.resourceType,direction:jobs.direction,status:jobs.status,createdAt:jobs.createdAt,updatedAt:jobs.updatedAt};
const jobScope = (organizationId:string) => and(eq(jobs.organizationId,organizationId),eq(jobs.provider,'quickbooks'));
const workerLimit = () => Math.max(1, Math.min(100, Number(process.env.QB_SYNC_LIMIT_PER_RUN) || 25));

async function selectedRevision(a:Actor, selection:z.infer<typeof items>, tx?:Tx) {
  const store=tx??db;
  const ids=(type:'invoice'|'payment')=>selection.items.filter(i=>i.resourceType===type).map(i=>i.id);
  const invoiceIds=ids('invoice'),paymentIds=ids('payment');
  const invoiceRows=invoiceIds.length?await store.select({id:invoices.id,updated:invoices.updatedAt,version:invoices.invoiceVersion,status:invoices.qbSyncStatus})
    .from(invoices).where(and(eq(invoices.organizationId,a.organizationId),inArray(invoices.id,invoiceIds))).orderBy(invoices.id):[];
  const paymentRows=paymentIds.length?await store.select({id:payments.id,updated:payments.updatedAt,invoiceUpdated:invoices.updatedAt,invoiceVersion:invoices.invoiceVersion})
    .from(payments).innerJoin(invoices,and(eq(payments.invoiceId,invoices.id),eq(payments.organizationId,invoices.organizationId)))
    .where(and(eq(payments.organizationId,a.organizationId),inArray(payments.id,paymentIds))).orderBy(payments.id):[];
  return fingerprint([selection,invoiceRows,paymentRows]);
}
export const listJobs = (organizationId:string,status:typeof jobs.$inferSelect.status|undefined,limit:number) => db.select(jobColumns).from(jobs)
  .where(and(jobScope(organizationId),status ? eq(jobs.status,status) : undefined)).orderBy(desc(jobs.createdAt),jobs.id).limit(limit);
export async function jobDetail(organizationId:string,id:string) {
  const [job] = await db.select(jobColumns).from(jobs).where(and(jobScope(organizationId),eq(jobs.id,id))).limit(1);
  if (!job) throw new StaffOperationError(404,'Job not found');
  return job;
}

// Legacy job payloads are not a release contract. Only a staff submission owned by this actor
// can release a strictly shaped result, and debug results require the current developer grant.
const count=z.number().int().nonnegative();
const pass=z.object({attempted:count,succeeded:count,failed:count});
const resultSchema=z.union([
  z.object({found:z.boolean()}),z.object({ids:z.array(key).max(50)}),z.object({triggered:z.literal(true)}),
  z.object({requested:count,synced:count,failed:count,skipped:count,rejected:count}),z.object({invoices:pass,payments:pass}),
  z.object({total:count,needsReview:count}),z.object({rows:z.array(z.object({qbInvoiceId:key,classification:z.enum(['open_ar','historical']),canImport:z.boolean()})).max(200)}),
  z.object({created:count,updated:count,skipped:count,excluded:count,failed:count,importedOpenAr:count,importedHistorical:count}),z.object({skipped:count}),
]);
export async function submissionResult(a:Actor,id:string) {
  const [r]=await db.select({payload:jobs.payloadJson}).from(jobs).where(and(jobScope(a.organizationId),eq(jobs.id,id),
    sql`${jobs.payloadJson}->>'kind'='qb_staff_v1' and ${jobs.payloadJson}->>'actor'=${a.userId}`)).limit(1);
  const payload=z.object({operation:z.string(),state:z.enum(['staged','claimed','completed','not_confirmed']),result:resultSchema.optional()}).safeParse(r?.payload);
  if(!payload.success || !await (payload.data.operation.startsWith('debug_')?dev:qbAdmin).available(a))throw new StaffOperationError(404,'Submission not found');
  return {jobId:id,state:payload.data.state,result:payload.data.result};
}

export function registerQuickBooksControls(registry:StaffOperationRegistry, syncPolicy:(org:string,tx?:Tx)=>Promise<string>) {
  registry.register(defineStaffRead({id:'quickbooks.submission_result',description:'Inspect your staged QuickBooks work without repeating a provider request.',transports:route('GET','/jobs/:id/submission'),
    input:z.object({id:key}).strict(),available:async a=>await qbAdmin.available(a)||await dev.available(a),authorize:()=>{},read:(a,i)=>submissionResult(a,i.id)}));
  registry.register(defineStaffRead({...qbAdmin,id:'quickbooks.queue',description:'Count local QuickBooks queue records.',input:empty,transports:route('GET','/queue'),
    read:a=>queue.getQuickBooksSyncQueueCountsForOrg({organizationId:a.organizationId,stabilityWindowMs:queue.getQuickBooksSyncStabilityWindowMs()})}));
  registry.register(defineStaffRead({...qbAdmin,id:'quickbooks.queue_items',description:'List local accounting queue eligibility and identifiers.',transports:route('GET','/queue/items'),
    input:z.object({page:z.number().int().min(1).default(1),pageSize:z.number().int().min(1).max(100).default(25),search:z.string().max(200).optional(),
      view:z.enum(['all','unsynced','queued','failed','synced']).default('all'),paymentMethod:z.enum(paymentMethodFilterDefinitions.map(m=>m.id) as [PaymentMethodFilter,...PaymentMethodFilter[]]).optional(),
      type:z.enum(['all','invoice','payment']).optional(),eligibility:z.enum(['all','queueable','syncable','blocked']).optional(),error:z.enum(['all','has_error','no_error']).optional(),
      sortBy:z.enum(['record','customer','type','state','eligibility','amount','updatedAt','createdAt']).optional(),sortDir:z.enum(['asc','desc']).optional()}).strict(),
    read:async(a,{page,pageSize,view,search,...filters})=>{
      const r=await queue.listQuickBooksSyncQueueItemsForOrg({organizationId:a.organizationId,page,pageSize,view,search,filters});
      return {page:r.page,pageSize:r.pageSize,totalPages:r.totalPages,totalCount:r.totalCount,items:r.items.map(({id,resourceType,queueState,eligibility,canTransmit,canManualForce})=>({id,resourceType,queueState,eligibility,canTransmit,canManualForce}))};
    }}));
  registry.register(defineStaffRead({...qbAdmin,id:'quickbooks.jobs',description:'List tenant sync job states, without provider payloads or errors.',transports:route('GET','/jobs'),
    input:z.object({status:z.enum(['pending','processing','synced','error','skipped']).optional(),limit:z.number().int().min(1).max(100).default(50)}).strict(),read:(a,i)=>listJobs(a.organizationId,i.status,i.limit)}));
  registry.register(defineStaffRead({...qbAdmin,id:'quickbooks.job',description:'Inspect a tenant sync job state.',transports:route('GET','/jobs/:id'),input:z.object({id:key}).strict(),read:(a,i)=>jobDetail(a.organizationId,i.id)}));
  registry.register(defineStaffRead({...qbAdmin,id:'quickbooks.worker_status',description:'Inspect worker scheduling state, without triggering work.',transports:route('GET','/worker/status'),input:empty,read:()=>worker.getWorkerStatus()}));
  registry.register(defineStaffRead({...qbAdmin,id:'quickbooks.suspicious_contacts',description:'Identify locally imported contacts needing staff review.',transports:route('GET','/repair/suspicious-contacts'),input:empty,
    read:async a=>{const rows=await qb.findSuspiciousQBContacts(a.organizationId);return {count:rows.length,contactIds:rows.slice(0,100).map(r=>r.contactId)};}}));
  registry.register(defineStaffProtected({...qbAdmin,id:'quickbooks.enqueue_selected',description:'Queue selected local accounting records without contacting QuickBooks.',version:'1',transports:route('POST','/queue/enqueue-selected'),input:items,effects:['Mark eligible selected records pending for later sync'],
    preview:async(a,i,tx)=>({summary:'Queue selected accounting records',details:i,revision:await selectedRevision(a,i,tx)}),execute:async(a,i,tx)=>{
      const {requested,queued,skipped,rejected}=await queue.enqueueSelectedQuickBooksSyncForOrg({organizationId:a.organizationId,items:i.items},tx);return {requested,queued,skipped,rejected};}}));

  // A staged job is deliberately never pending: the legacy poller interprets every pending job as a bulk push/pull.
  // Both the commit callback and the restart sweep use a committed compare-and-set before provider I/O.
  const staged = sql`${jobs.payloadJson}->>'kind'='qb_staff_v1' and ${jobs.payloadJson}->>'state'='staged'`;
  const handlers = new Map<string,(a:Actor,request:unknown,revision:string)=>Promise<unknown>>();
  async function deliver(organizationId:string,id:string) {
    const scope=and(jobScope(organizationId),eq(jobs.id,id),eq(jobs.status,'processing'));
    const [claim]=await db.update(jobs).set({payloadJson:sql`${jobs.payloadJson} || '{"state":"claimed"}'::jsonb`,updatedAt:new Date()})
      .where(and(scope,staged)).returning({payload:jobs.payloadJson});
    if(!claim)return;
    const owned=and(scope,sql`${jobs.payloadJson}->>'state'='claimed'`);
    const marker=sql`(${jobs.payloadJson} - 'request')`;
    try {
      const p=z.object({actor:key,role:key,operation:key,revision:z.string().regex(/^[a-f0-9]{64}$/),request:z.unknown()}).parse(claim.payload);
      const handler=handlers.get(p.operation);
      if(!handler || p.request===undefined)throw new Error('Unrecoverable submission');
      const actor={organizationId,userId:p.actor,organizationRole:p.role,permissions:[]};
      const result=resultSchema.parse(await handler(actor,p.request,p.revision));
      await db.update(jobs).set({status:'synced',updatedAt:new Date(),payloadJson:sql`${marker} || ${JSON.stringify({state:'completed',result})}::jsonb`}).where(owned);
    } catch {
      // If completion committed but its acknowledgement was lost, do not overwrite that receipt.
      await db.update(jobs).set({status:'error',updatedAt:new Date(),payloadJson:sql`${marker} || '{"state":"not_confirmed"}'::jsonb`}).where(owned);
    }
  }
  function stage<S extends z.AnyZodObject>(name:string,path:string,input:S,description:string,resource:'customers'|'invoices',direction:'push'|'pull',run:(a:Actor,i:z.output<S>)=>Promise<Record<string,unknown>>,developer=false,method:'POST'|'GET'='POST') {
    const access=developer?dev:qbAdmin;
    async function prepare(a:Actor,i:z.output<S>,tx?:Tx) {
      const conn=await qb.getActiveConnection(a.organizationId,tx);
      if(!conn) throw new StaffOperationError(409,'QuickBooks not connected');
      const policy=await syncPolicy(a.organizationId,tx);
      const selection=name==='sync_selected'?await selectedRevision(a,items.parse(i),tx):null;
      const pass=name==='trigger'||name==='flush'?[workerLimit(),queue.getQuickBooksSyncStabilityWindowMs()]:null;
      return fingerprint([a.organizationId,a.userId,a.organizationRole,name,i,conn.id,conn.companyId,policy,selection,pass]);
    }
    handlers.set(name,async(a,raw,revision)=>{
      const reviewed=input.parse(raw);
      if(!await access.available(a) || await prepare(a,reviewed)!==revision)throw new Error('Stale submission');
      return run(a,reviewed);
    });
    registry.register(defineStaffProtected({...access,id:'quickbooks.'+name,version:'1',input,description,transports:route(method,path),effects:[description,'GO records a tenant job before any provider request. Inspect its result separately.'],
      preview:async(a,i,tx)=>({revision:await prepare(a,i,tx),summary:description,details:{request:i}}),execute:async(a,i,tx)=>{
        const revision=await prepare(a,i,tx);
        const marker={kind:'qb_staff_v1',operation:name,actor:a.userId,role:a.organizationRole,revision,request:input.parse(i)};
        const [job]=await tx.insert(jobs).values({organizationId:a.organizationId,provider:'quickbooks',resourceType:resource,direction,status:'processing',payloadJson:{...marker,state:'staged'}}).returning({id:jobs.id});
        afterOperationalCommit(()=>deliver(a.organizationId,job.id));
        return {jobId:job.id,status:'staged'};
      }}));
  }
  stage('sync_selected','/queue/sync-selected',items,'Force sync only the selected eligible local records.','invoices','push',async(a,i)=>{
    const {requested,synced,failed,skipped,rejected}=await queue.runSelectedQuickBooksSyncForOrg({organizationId:a.organizationId,items:i.items,syncMode:'manual_force',actor:{userId:a.userId,userName:null}});return {requested,synced,failed,skipped,rejected};});
  for(const [name,path] of [['flush','/flush'],['trigger','/jobs/trigger']]) stage(name,path,empty,name==='trigger'?'Process pending tenant jobs according to the organization sync policy.':'Run one bounded tenant queue pass respecting the stability window.','invoices','push',async a=>{
    if(name==='trigger' && await syncPolicy(a.organizationId)!=='queue_only'){await worker.triggerJobProcessing(a.organizationId);return {triggered:true};}
    const r=await queue.runQuickBooksSyncWorkerForOrg({organizationId:a.organizationId,stabilityWindowMs:queue.getQuickBooksSyncStabilityWindowMs(),limitPerRun:workerLimit(),ignoreStabilityWindow:false,includeFailed:true,log:false});return {invoices:r.invoices,payments:r.payments};});
  stage('preview_invoices','/import-preview/invoices',z.object({scope:z.enum(['open_ar','historical','all_unsynced']).default('open_ar'),page:z.number().int().positive().default(1),pageSize:z.union([z.literal(25),z.literal(50),z.literal(100),z.literal(200)]).default(50)}).strict(),'Fetch a bounded invoice classification preview.','invoices','pull',async(a,i)=>{
    const r=await qb.fetchQBInvoicePreviewPage({...i,organizationId:a.organizationId,includeReferenceDebug:false});return {rows:r.rows.map(({qbInvoiceId,classification,canImport})=>({qbInvoiceId,classification,canImport}))};},false,'GET');
  stage('import_invoices','/import/invoices',z.object({invoices:z.array(z.object({qbId:key,classification:z.enum(['open_ar','historical','skip'])}).strict()).min(1).max(100)}).strict(),'Import selected invoice snapshots with reviewed classifications.','invoices','pull',async(a,i)=>{
    const modes=Object.fromEntries(i.invoices.map(row=>[row.qbId,row.classification]));const ids=Object.keys(modes).filter(id=>modes[id]!=='skip');
    if(!ids.length)return {skipped:i.invoices.length};
    const {created,updated,skipped,excluded,failed,importedOpenAr,importedHistorical}=await qb.importQBInvoicesByIds(a.organizationId,ids,'auto',a.userId,modes);return {created,updated,skipped,excluded,failed,importedOpenAr,importedHistorical};});
  stage('preview_customers','/import-preview/customers',empty,'Fetch customer import counts without contact details.','customers','pull',async a=>{const r=await qb.fetchQBCustomersForPreview(a.organizationId);return {total:r.length,needsReview:r.filter(c=>c.contactNeedsReview).length};},false,'GET');
  stage('debug_invoice','/debug/invoice/:invoiceNumber',z.object({invoiceNumber:key}).strict(),'Check whether a QuickBooks invoice number exists.','invoices','pull',async(a,i)=>({found:!!await qb.fetchQBInvoiceByNumber(a.organizationId,i.invoiceNumber)}),true,'GET');
  stage('debug_customer','/debug/customer/:customerId',z.object({customerId:key}).strict(),'Check whether a QuickBooks customer ID exists.','customers','pull',async(a,i)=>({found:!!await qb.fetchQBCustomerForInspection(a.organizationId,i.customerId)}),true,'GET');
  stage('debug_customer_search','/debug/customer-search',z.object({q:key}).strict(),'Search QuickBooks customers for matching IDs only.','customers','pull',async(a,i)=>({ids:(await qb.searchQBCustomersForInspection(a.organizationId,i.q)).slice(0,50).map(row=>row.qbCustomerId)}),true,'GET');
  return async function recoverUnclaimedSubmissions() {
    const rows=await db.select({id:jobs.id,org:jobs.organizationId}).from(jobs)
      .where(and(eq(jobs.provider,'quickbooks'),eq(jobs.status,'processing'),staged)).orderBy(jobs.createdAt,jobs.id).limit(10);
    for(const row of rows)await deliver(row.org,row.id);
  };
}
