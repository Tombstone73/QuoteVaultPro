import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Express, Request } from 'express';
import { z } from 'zod';
import { accountingSyncJobs as jobs, invoices, payments, userOrganizations, users, organizations } from '@shared/schema';
import { paymentMethodFilterDefinitions, type PaymentMethodFilter } from '@shared/paymentMethodCatalog';
import { db } from '../db';
import * as queue from '../services/quickbooksSyncQueueWorker';
import * as qb from '../quickbooksService';
import * as worker from '../workers/syncProcessor';
import { afterOperationalCommit, withOperationalEventScope } from '../services/operationalDependencyEvents';
import { defineStaffProtected, defineStaffRead, staffActorFromRequest, staffOperationsFor, StaffOperationError, type StaffOperationRegistry, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';
import { recordTarget, runRecordAction, type RecordAction } from '../services/quickbooksRecordSync';
import * as inspect from './quickbooksInspection';
import { encryptQuickBooksToken, decryptQuickBooksToken } from '../services/quickbooksCredentialManager';

const base = '/api/integrations/quickbooks';
const empty = z.object({}).strict();
const key = z.string().trim().min(1).max(160);
const items = z.object({ items: z.array(z.object({ id: key, resourceType: z.enum(['invoice','payment']) }).strict()).min(1).max(100) }).strict();
const route = (method:'GET'|'POST', path:string) => [{method,path:base+path}];
type Actor = StaffOperationActor;
type Tx = StaffOperationTransaction;

export async function executeNativeQuickBooks(app:Express,req:Request,name:string,input:Record<string,unknown>){
  const ops=staffOperationsFor(app),a=staffActorFromRequest(req);
  const r=await withOperationalEventScope(()=>db.transaction(tx=>ops.execute(`quickbooks.${name}`,a,input,tx)),{origin:'staff'}) as {jobId?:string;outcome?:string};
  if(!r.jobId)return {state:'completed',result:r};
  const receipt=await ops.read('quickbooks.submission_result',a,{id:r.jobId}) as {jobId:string;state:string;result?:{outcome?:string}};
  return {...receipt,browser:receipt.state==='completed'?await nativeReply(a,r.jobId):undefined};
}

function policy(developer:boolean,staff=false) {
  return { authorize: () => {}, available: async (a:Actor, tx?:Tx) => {
    if (!staff && !developer && !['admin','owner'].includes(a.organizationRole ?? '')) return false;
    const [row] = await (tx ?? db).select({role:userOrganizations.role,developer:users.isPlatformDeveloper}).from(userOrganizations)
      .innerJoin(users,eq(users.id,userOrganizations.userId)).innerJoin(organizations,eq(organizations.id,userOrganizations.organizationId))
      .where(and(eq(userOrganizations.userId,a.userId),eq(userOrganizations.organizationId,a.organizationId),eq(userOrganizations.isActive,true),eq(users.accountType,'INTERNAL_USER'),
        eq(organizations.isArchived,false),eq(organizations.deleteState,'active'))).limit(1);
    return staff ? !!row : developer ? row?.developer === true : ['admin','owner'].includes(row?.role ?? '');
  }};
}
export const qbAdmin = policy(false);
const dev = policy(true);
const tenantStaff=policy(false,true);
const recordOps=new Set(['invoice_retry','invoice_sync','payment_sync']);
const jobColumns = {id:jobs.id,resourceType:jobs.resourceType,direction:jobs.direction,status:jobs.status,createdAt:jobs.createdAt,updatedAt:jobs.updatedAt};
const jobScope = (organizationId:string) => and(eq(jobs.organizationId,organizationId),eq(jobs.provider,'quickbooks'));
const workerLimit = () => Math.max(1, Math.min(100, Number(process.env.QB_SYNC_LIMIT_PER_RUN) || 25));

async function selectedRevision(a:Actor, selection:z.infer<typeof items>, tx?:Tx) {
  const store=tx??db;
  const ids=(type:'invoice'|'payment')=>selection.items.filter(i=>i.resourceType===type).map(i=>i.id);
  const invoiceIds=ids('invoice'),paymentIds=ids('payment');
  const invoiceRows=invoiceIds.length?await store.select({id:invoices.id,updated:invoices.updatedAt,version:invoices.invoiceVersion,status:invoices.qbSyncStatus})
    .from(invoices).where(and(eq(invoices.organizationId,a.organizationId),inArray(invoices.id,invoiceIds))).orderBy(invoices.id):[];
  const paymentRows=paymentIds.length?await store.select({id:payments.id,updated:payments.updatedAt,invoiceUpdated:invoices.updatedAt,invoiceVersion:invoices.invoiceVersion,
    batchId:payments.customerPaymentBatchId})
    .from(payments).innerJoin(invoices,and(eq(payments.invoiceId,invoices.id),eq(payments.organizationId,invoices.organizationId)))
    .where(and(eq(payments.organizationId,a.organizationId),inArray(payments.id,paymentIds))).orderBy(payments.id):[];
  const batchIds = [...new Set(paymentRows.flatMap(row => row.batchId ? [row.batchId] : []))];
  if (!batchIds.length) {
    return fingerprint([selection, invoiceRows, paymentRows.map(({ batchId: _batchId, ...row }) => row)]);
  }
  const allocations = await store.select({ id: payments.id, batchId: payments.customerPaymentBatchId, updated: payments.updatedAt,
    amountCents: payments.amountCents, status: payments.status, syncStatus: payments.syncStatus, qbPaymentId: payments.externalAccountingId,
    invoiceUpdated: invoices.updatedAt, invoiceVersion: invoices.invoiceVersion, qbInvoiceId: invoices.qbInvoiceId })
    .from(payments).innerJoin(invoices, and(eq(payments.invoiceId, invoices.id), eq(payments.organizationId, invoices.organizationId)))
    .where(and(eq(payments.organizationId, a.organizationId), inArray(payments.customerPaymentBatchId, batchIds))).orderBy(payments.id);
  // A staged review of individual allocations from an older release cannot
  // authorize the newly supported whole-tender transmission on restart.
  return fingerprint(['whole_customer_tender', selection, invoiceRows, paymentRows, allocations]);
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
  z.object({review:z.object({
    digest:z.string().regex(/^[a-f0-9]{64}$/), netArCents:count.optional(),
    rows:z.array(z.object({id:key,doc:z.string(),total:z.number().nullable(),tax:z.number().nullable(),balance:z.number().nullable(),
      currency:z.string(),classification:z.string(),warnings:z.array(z.string()),numbering:z.string(),ar:z.string(),source:z.string(),
      customer:z.string().nullable(),local:z.string().nullable(),customerName:z.string().nullable().optional(),
      amountDueCents:count.nullable().optional(),action:z.enum(['post','activate','historical','skip']).optional()})).max(100),
  })}),
  z.object({outcome:z.enum(['synced','already_synced','disconnected','already_disconnected'])}),
  z.object({found:z.boolean()}),z.object({ids:z.array(key).max(50)}),z.object({triggered:z.literal(true)}),
  z.object({requested:count,synced:count,failed:count,skipped:count,rejected:count}),z.object({invoices:pass,payments:pass}),
  z.object({total:count,needsReview:count}),z.object({rows:z.array(z.object({qbInvoiceId:key,classification:z.enum(['open_ar','historical']),canImport:z.boolean()})).max(200)}),
  z.object({created:count,updated:count,skipped:count,excluded:count,failed:count,importedOpenAr:count,importedHistorical:count,stagedForReview:count.optional(),numberingConflicts:count.optional(),netArCents:count.optional()}),z.object({skipped:count}),
]);
export async function submissionResult(a:Actor,id:string,byReview=false) {
  const [r]=await db.select({id:jobs.id,payload:jobs.payloadJson}).from(jobs).where(and(jobScope(a.organizationId),byReview
    ? sql`${jobs.payloadJson}->>'operation'='import_invoices' and ${jobs.payloadJson}->>'reviewJobId'=${id}` : eq(jobs.id,id),
    sql`${jobs.payloadJson}->>'kind'='qb_staff_v1' and ${jobs.payloadJson}->>'actor'=${a.userId}`)).limit(1);
  const payload=z.object({operation:z.string(),state:z.enum(['staged','claimed','completed','not_confirmed','stale','failed','uncertain','abandoned']),result:resultSchema.optional()}).safeParse(r?.payload);
  if(!payload.success || !await (recordOps.has(payload.data.operation)?tenantStaff:payload.data.operation.startsWith('debug_')?dev:qbAdmin).available(a))throw new StaffOperationError(404,'Submission not found');
  return {jobId:r.id,state:payload.data.state==='not_confirmed'?'uncertain':payload.data.state,result:payload.data.result};
}

export async function nativeReply(a:Actor,id:string){
  const receipt=await submissionResult(a,id);
  if(receipt.state!=='completed')return undefined;
  const [r]=await db.select({sealed:sql<string>`${jobs.payloadJson}->>'sealed'`}).from(jobs).where(and(jobScope(a.organizationId),eq(jobs.id,id),sql`${jobs.payloadJson}->>'actor'=${a.userId}`)).limit(1);
  if(!r?.sealed)return undefined;
  const decoded=decryptQuickBooksToken(r.sealed);if(!decoded.wasEncrypted)throw new StaffOperationError(409,'Private receipt unavailable');
  const {job,org,user,reply}=JSON.parse(decoded.value);if(job!==id||org!==a.organizationId||user!==a.userId)throw new StaffOperationError(404,'Receipt unavailable');return reply as NonNullable<ReturnType<typeof inspect.browserReply>>;
}

async function boundReview(a:Actor,i:z.infer<typeof inspect.confirmedImportInput>,tx?:Tx){
  const [r]=await (tx??db).select({payload:jobs.payloadJson}).from(jobs).where(and(jobScope(a.organizationId),eq(jobs.id,i.reviewJobId),eq(jobs.status,'synced'),sql`${jobs.payloadJson}->>'actor'=${a.userId} and ${jobs.payloadJson}->>'operation'='inspect_import'`)).limit(1);
  const p=r?.payload as {result?:{review?:qb.QBImportReview};selection?:string;connection?:string}|undefined;
  const conn=await qb.getActiveConnection(a.organizationId,tx);
  if(!p?.result?.review||p.result.review.digest!==i.reviewDigest||p.selection!==fingerprint(inspect.resolveInvoiceImport(i))||p.connection!==fingerprint([conn?.id,conn?.companyId]))throw new StaffOperationError(409,'Inspect this exact invoice selection before confirming.');
  return p.result.review;
}

export function registerQuickBooksControls(registry:StaffOperationRegistry, syncPolicy:(org:string,tx?:Tx)=>Promise<string>) {
  registry.register(defineStaffRead({id:'quickbooks.submission_result',description:'Inspect your staged QuickBooks work without repeating a provider request.',transports:route('GET','/jobs/:id/submission'),
    input:z.object({id:key,byReview:z.boolean().optional()}).strict(),...tenantStaff,read:(a,i)=>submissionResult(a,i.id,i.byReview)}));
  registry.register(defineStaffRead({...qbAdmin,id:'quickbooks.connect_handoff',description:'Start QuickBooks authorization in the authenticated browser only. No OAuth URL or state is returned to dispatch.',transports:route('GET','/auth-url'),input:empty,
    read:()=>({browserOnly:true,href:'/settings/integrations',instruction:'Open Integrations and select Connect QuickBooks in your signed-in browser.'})}));
  const targetId=z.object({id:key}).strict();
  registry.register(defineStaffProtected({...tenantStaff,id:'quickbooks.invoice_queue',description:'Queue one approved invoice for accounting sync without contacting QuickBooks.',transports:[{method:'POST',path:'/api/invoices/:id/qb/queue'}],version:'1',input:targetId,
    effects:['Mark the approved invoice pending and record an audit entry'],preview:async(a,i,tx)=>{const {invoice}=await recordTarget(a,i.id,'invoice_queue',tx);return {summary:'Queue approved invoice',details:i,revision:fingerprint([invoice.id,invoice.invoiceVersion,invoice.updatedAt])};},execute:(a,i,tx)=>runRecordAction(a,i.id,'invoice_queue',tx)}));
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
  registry.register(defineStaffRead({...qbAdmin,id:'quickbooks.suspicious_contacts',description:'Identify locally imported contacts needing staff review. Pass nextOffset as offset to continue.',transports:route('GET','/repair/suspicious-contacts'),
    input:z.object({offset:z.number().int().nonnegative().safe().default(0)}).strict(),
    read:async(a,{offset})=>{
      const rows=await qb.findSuspiciousQBContacts(a.organizationId);
      const contactIds=rows.slice(offset,offset+100).map(r=>r.contactId);
      return {count:rows.length,contactIds,nextOffset:offset+contactIds.length<rows.length?offset+contactIds.length:null};
    }}));
  registry.register(defineStaffProtected({...qbAdmin,id:'quickbooks.enqueue_selected',description:'Queue selected local accounting records without contacting QuickBooks.',version:'1',transports:route('POST','/queue/enqueue-selected'),input:items,effects:['Mark eligible selected records pending for later sync'],
    preview:async(a,i,tx)=>({summary:'Queue selected accounting records',details:i,revision:await selectedRevision(a,i,tx)}),execute:async(a,i,tx)=>{
      const {requested,queued,skipped,rejected}=await queue.enqueueSelectedQuickBooksSyncForOrg({organizationId:a.organizationId,items:i.items},tx);return {requested,queued,skipped,rejected};}}));

  // A staged job is deliberately never pending: the legacy poller interprets every pending job as a bulk push/pull.
  // Both the commit callback and the restart sweep use a committed compare-and-set before provider I/O.
  const staged = sql`${jobs.payloadJson}->>'kind'='qb_staff_v1' and ${jobs.payloadJson}->>'state'='staged'`;
  type Complete=(tx:Tx,data:qb.QBInvoiceImportResult)=>Promise<void>;
  const handlers = new Map<string,(a:Actor,request:unknown,revision:string,complete:Complete)=>Promise<unknown>>();
  async function deliver(organizationId:string,id:string) {
    const scope=and(jobScope(organizationId),eq(jobs.id,id),eq(jobs.status,'processing'));
    const [claim]=await db.update(jobs).set({payloadJson:sql`${jobs.payloadJson} || jsonb_build_object('state','claimed','claimedAt',extract(epoch from clock_timestamp()))`,updatedAt:new Date()})
      .where(and(scope,staged)).returning({payload:jobs.payloadJson});
    if(!claim)return;
    const owned=and(scope,sql`${jobs.payloadJson}->>'state'='claimed'`);
    const marker=sql`(${jobs.payloadJson} - 'request')`;
    try {
      const p=z.object({actor:key,role:key,operation:key,revision:z.string().regex(/^[a-f0-9]{64}$/),request:z.unknown()}).parse(claim.payload);
      const handler=handlers.get(p.operation);
      if(!handler || p.request===undefined)throw new Error('Unrecoverable submission');
      const actor={organizationId,userId:p.actor,organizationRole:p.role,permissions:[]};
      const finish=async(store:Tx|typeof db,outcome:object)=>{
        const result=resultSchema.parse(outcome),reply=inspect.browserReply(outcome);
        const sealed=reply?encryptQuickBooksToken(JSON.stringify({job:id,org:organizationId,user:p.actor,reply})):undefined;
        const rows=await store.update(jobs).set({status:'synced',updatedAt:new Date(),payloadJson:sql`${marker} || ${JSON.stringify({state:'completed',result,sealed})}::jsonb`}).where(owned).returning({id:jobs.id});
        if(!rows.length)throw new Error('Submission no longer claimed');
      };
      const outcome=await handler(actor,p.request,p.revision,async(tx,data)=>{if(!await qbAdmin.available(actor,tx))throw new Error('Authorization changed');await boundReview(actor,inspect.confirmedImportInput.parse(p.request),tx);await finish(tx,inspect.importResult(data));}) as object;
      if(p.operation!=='import_invoices')await finish(db,outcome);
    } catch (error) {
      // If completion committed but its acknowledgement was lost, do not overwrite that receipt.
      const operation=(claim.payload as {operation:string}).operation;
      const sqlState = (error as { code?: string; cause?: { code?: string } })?.code
        ?? (error as { cause?: { code?: string } })?.cause?.code;
      const rolledBackImport = operation === 'import_invoices' && (sqlState === '40001' || sqlState === '23505');
      const stale=rolledBackImport || error instanceof Error && (['Stale submission','QuickBooks inspection selection changed','QuickBooks review changed; no invoices imported','Invoice numbering changed since review','Inspect this exact invoice selection before confirming.'].includes(error.message));
      const readOnly=/^(inspect_|debug_|preview_)/.test(operation);
      const state=stale?'stale':readOnly?'failed':'uncertain';
      await db.update(jobs).set({status:'error',updatedAt:new Date(),payloadJson:sql`${marker} || ${JSON.stringify({state})}::jsonb`}).where(owned);
    }
  }
  function stage<S extends z.AnyZodObject>(name:string,path:string,input:S,description:string,resource:'customers'|'invoices',direction:'push'|'pull',run:(a:Actor,i:z.output<S>,complete:Complete)=>Promise<Record<string,unknown>>,developer=false,method:'POST'|'GET'='POST') {
    const isRecord=recordOps.has(name);
    const access=isRecord?tenantStaff:developer?dev:qbAdmin;
    async function prepare(a:Actor,i:z.output<S>,tx?:Tx) {
      const conn=await qb.getActiveConnection(a.organizationId,tx);
      if(name==='import_invoices')await boundReview(a,inspect.confirmedImportInput.parse(i),tx);
      if(name==='inspect_import')inspect.resolveInvoiceImport(inspect.invoiceImportInput.parse(i));
      const inspection=['inspect_import','preview_invoices','preview_customers','import_invoices','debug_customer','debug_invoice','debug_customer_search'].includes(name);
      if(inspection && !String(process.env.QUICKBOOKS_TOKEN_ENCRYPTION_KEY||process.env.QB_TOKEN_ENCRYPTION_KEY||'').trim())throw new StaffOperationError(503,'Secure QuickBooks result storage is not configured.');
      if(!conn && !inspection && !isRecord && name!=='disconnect') throw new StaffOperationError(409,'QuickBooks not connected');
      const policy=await syncPolicy(a.organizationId,tx);
      const target=isRecord?await recordTarget(a,i.id,name as RecordAction,tx):null;
      if(target?.payment && !conn && !target.payment.externalAccountingId && target.payment.syncStatus!=='synced')throw new StaffOperationError(409,'QuickBooks not connected');
      const selection=target?.payment?.customerPaymentBatchId
        ? await selectedRevision(a, { items: [{ id: target.payment.id, resourceType: 'payment' }] }, tx)
        :target?[target.invoice.id,target.invoice.updatedAt,target.invoice.invoiceVersion,target.invoice.qbInvoiceId,target.invoice.accountingApprovedVersion,
        target.payment?.id,target.payment?.updatedAt,target.payment?.externalAccountingId,target.payment?.syncStatus]:name==='sync_selected'?await selectedRevision(a,items.parse(i),tx):null;
      const pass=name==='trigger'||name==='flush'?[workerLimit(),queue.getQuickBooksSyncStabilityWindowMs()]:null;
      return fingerprint([a.organizationId,a.userId,a.organizationRole,name,i,conn?.id,conn?.companyId,policy,selection,pass]);
    }
    handlers.set(name,async(a,raw,revision,complete)=>{
      const reviewed=input.parse(raw);
      if(!await access.available(a) || await prepare(a,reviewed)!==revision)throw new Error('Stale submission');
      return run(a,reviewed,complete);
    });
    registry.register(defineStaffProtected({...access,id:'quickbooks.'+name,version:'1',input,description,transports:path.startsWith('/api/')?[{method,path}]:route(method,path),effects:[description,'GO records a tenant job before any provider request. Inspect its result separately.'],
      preview:async(a,i,tx)=>({revision:await prepare(a,i,tx),summary:description,details:{request:i,...(name==='import_invoices'?{review:await boundReview(a,inspect.confirmedImportInput.parse(i),tx)}:{})}}),execute:async(a,i,tx)=>{
        const revision=await prepare(a,i,tx);
        const targetKey=isRecord?`${name==='payment_sync'?'payment':'invoice'}:${i.id}`:name==='disconnect'?'disconnect':null;
        if(targetKey){
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${a.organizationId+':qb:'+targetKey},0))`);
          const [active]=await tx.select({id:jobs.id}).from(jobs).where(and(jobScope(a.organizationId),eq(jobs.status,'processing'),sql`${jobs.payloadJson}->>'kind'='qb_staff_v1' and ${jobs.payloadJson}->>'targetKey'=${targetKey} and ${jobs.payloadJson}->>'state' in ('staged','claimed')`)).limit(1);
          if(active)throw new StaffOperationError(409,'A QuickBooks submission for this target already exists. Inspect its status before retrying.');
        }
        let binding:Record<string,unknown>={};
        if(name==='inspect_import'){const conn=await qb.getActiveConnection(a.organizationId,tx);binding={selection:fingerprint(inspect.resolveInvoiceImport(inspect.invoiceImportInput.parse(i))),connection:fingerprint([conn?.id,conn?.companyId])};}
        if(name==='import_invoices'){
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${a.organizationId+':qb-import'},0))`);
          const [prior]=await tx.select({id:jobs.id}).from(jobs).where(and(jobScope(a.organizationId),sql`${jobs.payloadJson}->>'reviewJobId'=${i.reviewJobId} and ${jobs.payloadJson}->>'actor'=${a.userId}`)).limit(1);
          if(prior)return {jobId:prior.id,status:'existing'};
          const ids=inspect.resolveInvoiceImport(inspect.confirmedImportInput.parse(i)).ids;
          const [pending]=await tx.select({id:jobs.id}).from(jobs).where(and(jobScope(a.organizationId),eq(jobs.status,'processing'),sql`${jobs.payloadJson}->>'operation'='import_invoices' and (${jobs.payloadJson}->'ids' is null or exists(select 1 from jsonb_array_elements_text(${jobs.payloadJson}->'ids') x where x in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))))`)).limit(1);
          if(pending)throw new StaffOperationError(409,'An import for these invoices awaits reconciliation.');
          binding={reviewJobId:i.reviewJobId,ids};
        }
        const marker={kind:'qb_staff_v1',operation:name,actor:a.userId,role:a.organizationRole,revision,request:input.parse(i),...binding,...(targetKey&&{targetKey})};
        const [job]=await tx.insert(jobs).values({organizationId:a.organizationId,provider:'quickbooks',resourceType:resource,direction,status:'processing',payloadJson:{...marker,state:'staged'}}).returning({id:jobs.id});
        const ticket={jobId:job.id,status:'staged'};
        afterOperationalCommit(()=>deliver(a.organizationId,job.id));
        return ticket;
      }}));
  }
  stage('invoice_retry','/api/invoices/:id/retry-qb-sync',targetId,'Retry an approved invoice sync and record the outcome.','invoices','push',(a,i)=>runRecordAction(a,i.id,'invoice_retry'));
  stage('invoice_sync','/api/invoices/:id/qb/sync',targetId,'Synchronize one approved tenant invoice.','invoices','push',(a,i)=>runRecordAction(a,i.id,'invoice_sync'));
  stage('payment_sync','/api/payments/:id/qb/sync',targetId,'Synchronize an eligible payment or its complete customer tender.','invoices','push',(a,i)=>runRecordAction(a,i.id,'payment_sync'));
  stage('disconnect','/disconnect',empty,'Disconnect this organization from QuickBooks, attempting revocation of its current authorization.','customers','pull',async a=>{await qb.disconnectConnectionForOrganization(a.organizationId);return {outcome:'disconnected'};});
  stage('sync_selected','/queue/sync-selected',items,'Force sync only the selected eligible local records.','invoices','push',async(a,i)=>{
    const {requested,synced,failed,skipped,rejected}=await queue.runSelectedQuickBooksSyncForOrg({organizationId:a.organizationId,items:i.items,syncMode:'manual_force',actor:{userId:a.userId,userName:null}});return {requested,synced,failed,skipped,rejected};});
  for(const [name,path] of [['flush','/flush'],['trigger','/jobs/trigger']]) stage(name,path,empty,name==='trigger'?'Process pending tenant jobs according to the organization sync policy.':'Run one bounded tenant queue pass respecting the stability window.','invoices','push',async a=>{
    if(name==='trigger' && await syncPolicy(a.organizationId)!=='queue_only'){await worker.triggerJobProcessing(a.organizationId);return {triggered:true};}
    const r=await queue.runQuickBooksSyncWorkerForOrg({organizationId:a.organizationId,stabilityWindowMs:queue.getQuickBooksSyncStabilityWindowMs(),limitPerRun:workerLimit(),ignoreStabilityWindow:false,includeFailed:true,log:false});return {invoices:r.invoices,payments:r.payments};});
  stage('preview_invoices','/import-preview/invoices',inspect.previewInput,'Fetch a bounded invoice classification preview.','invoices','pull',(a,i)=>inspect.invoicePreview(a.organizationId,i),false,'GET');
  stage('inspect_import','/import/inspection',inspect.invoiceImportInput,'Inspect source amounts, currency, warnings, numbering and A/R effects without importing.','invoices','pull',(a,i)=>inspect.inspectImport(a.organizationId,a.userId,i));
  stage('import_invoices','/import/invoices',inspect.confirmedImportInput,'Import only if the inspected source and accounting effects are unchanged.','invoices','pull',(a,i,complete)=>inspect.importInvoices(a.organizationId,a.userId,i,complete));
  stage('preview_customers','/import-preview/customers',empty,'Fetch customer import counts without contact details.','customers','pull',a=>inspect.customerPreview(a.organizationId),false,'GET');
  stage('debug_invoice','/debug/invoice/:invoiceNumber',z.object({invoiceNumber:key,rawOnly:z.boolean().optional()}).strict(),'Inspect a QuickBooks invoice number.','invoices','pull',(a,i)=>inspect.invoiceLookup(a.organizationId,i.invoiceNumber,i.rawOnly),true,'GET');
  stage('debug_customer','/debug/customer/:customerId',z.object({customerId:key}).strict(),'Inspect a QuickBooks customer ID.','customers','pull',(a,i)=>inspect.customerLookup(a.organizationId,i.customerId),true,'GET');
  stage('debug_customer_search','/debug/customer-search',z.object({q:key}).strict(),'Search QuickBooks customers.','customers','pull',(a,i)=>inspect.customerSearch(a.organizationId,i.q),true,'GET');
  return async function recoverUnclaimedSubmissions() {
    // Imported accounting rows and their completed receipt commit together. Fence an
    // abandoned confirmed import: a late writer loses its final CAS and rolls back.
    await db.update(jobs).set({status:'error',updatedAt:new Date(),payloadJson:sql`(${jobs.payloadJson} - 'request') || '{"state":"abandoned"}'::jsonb`}).where(and(eq(jobs.provider,'quickbooks'),eq(jobs.status,'processing'),sql`${jobs.payloadJson}->>'kind'='qb_staff_v1' and ${jobs.payloadJson}->>'operation' in ('import_invoices','inspect_import','preview_invoices','preview_customers','debug_invoice','debug_customer','debug_customer_search') and ${jobs.payloadJson}->>'state'='claimed' and coalesce((${jobs.payloadJson}->>'claimedAt')::numeric,extract(epoch from ${jobs.updatedAt})) < extract(epoch from clock_timestamp())-900`));
    const rows=await db.select({id:jobs.id,org:jobs.organizationId}).from(jobs)
      .where(and(eq(jobs.provider,'quickbooks'),eq(jobs.status,'processing'),staged)).orderBy(jobs.createdAt,jobs.id).limit(10);
    for(const row of rows)await deliver(row.org,row.id);
  };
}
