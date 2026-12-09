import { getTableName, sql, type SQL } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import * as schema from '@shared/schema';
import { StaffOperationError, type StaffOperationTransaction } from './index';

type Key = keyof typeof schema;
type Options = { disconnectOAuth:boolean; deleteQBCustomers:boolean };
type Mutation = { key:Key; where:SQL; set?:Record<string,string|null>; transactionTime?:boolean };
const pageSize = 256, sampleSize = 16;
const reject = (message:string):never=>{throw new StaffOperationError(409,message);};
const tableName=(key:Key)=>getTableName(schema[key] as typeof schema.orders);
const relation=(name:string)=>sql`public.${sql.identifier(name)}`;
const byParent=(column:string,parent:Key,condition:SQL)=>sql`${sql.identifier(column)} in (select id from ${relation(tableName(parent))} where ${condition})`;

// The old native reset selected some tables by tenant and others through an owned parent.
// Keep those predicates explicit. Catalog discovery may veto a plan, never expand its write set.
function mutations(org:string,qb?:Options):Mutation[] {
  const local=sql`organization_id=${org}`, list:Mutation[]=[];
  const add=(key:Key,where:SQL=local,set?:Mutation['set'])=>{list.push({key,where,set});};
  const children=(keys:Key[],column:string,parent:Key,where=local)=>{for(const key of keys)add(key,byParent(column,parent,where));};
  if (!qb) {
    for(const key of ['lineItemProofVersions','prepressSessions','lineItemFiles','lineItemDesignBriefs','lineItemDesignCostSummaries','orderLineItemNotes','orderLineItemComponents','paymentWebhookEvents','invoiceEmailLogs','invoiceReminderLogs','invoiceReminderSettings','payments','invoices','jobStatuses','jobs','inventoryReservations','orderInternalNotes','orderListNotes','orderStatusEvents','orderStatusPills','orderWorkflowTransitions','orderWorkflowStatuses','orderWorkflowVersions','reprintRequests','pickupTickets','fulfillmentEvents','shipments','productionEvents','orders','productionJobs','quoteAttachments','quotes','customers','inboundOrderSources','importJobs','portalFollowUpItems','outboundNotifications','accountingSyncJobs'] as const)add(key);
    add('auditLogs',sql`${local} and action_type not in ('org.transactional_reset.completed','org.qb_import_reset.completed')`); // keep durable replay receipts
    children(['lineItemProofApprovals','lineItemProofManualApprovalOverrides','proofAccessTokens'],'proof_version_id','lineItemProofVersions');
    children(['invoiceLineItems'],'invoice_id','invoices');
    children(['jobFiles','jobNotes','jobStatusLog'],'job_id','jobs');
    children(['orderMaterialUsage','orderAttachments','orderAuditLog','orderLineItems'],'order_id','orders');
    children(['shipmentItems','shipmentOrders'],'shipment_id','shipments');
    children(['quoteAttachmentPages'],'attachment_id','quoteAttachments');
    children(['quoteListNotes','quoteWorkflowStates','quoteLineItems'],'quote_id','quotes');
    children(['customerNotes','customerCreditTransactions','customerProductionFolderReferences','customerVisibleProducts','customerContacts'],'customer_id','customers');
    const inbound=byParent('source_id','inboundOrderSources',local);
    add('inboundOrderRecords',inbound);
    children(['inboundOrderDecisionFlags','inboundOrderEvents','inboundOrderFiles','inboundOrderLineItems','inboundOrderReviewSnapshots','inboundOrderWarnings'],'inbound_record_id','inboundOrderRecords',sql`${local} and ${inbound}`);
    children(['importJobRows'],'job_id','importJobs');
  } else {
    const imported=sql`${local} and import_source='quickbooks'`;
    add('invoices',imported);
    children(['invoiceLineItems','payments','invoiceEmailLogs','invoiceReminderLogs'],'invoice_id','invoices',imported);
    const safe=sql`${local} and external_accounting_id is not null
      and not exists(select 1 from public.orders o where o.customer_id=customers.id)
      and not exists(select 1 from public.invoices i where i.customer_id=customers.id and (i.organization_id<>${org} or i.import_source is distinct from 'quickbooks'))
      and not exists(select 1 from public.customer_contacts c where c.customer_id=customers.id and c.external_source is distinct from 'quickbooks')`;
    if(qb.deleteQBCustomers){add('customers',safe); children(['customerNotes','customerCreditTransactions','customerProductionFolderReferences','customerVisibleProducts'],'customer_id','customers',safe);}
    add('customerContacts',sql`${byParent('customer_id','customers',local)} and external_source='quickbooks'`);
    add('customers',sql`${local} and external_accounting_id is not null ${qb.deleteQBCustomers?sql`and not (${safe})`:sql``}`, {external_accounting_id:null,sync_status:null,sync_error:null,synced_at:null});
    add('invoices',sql`${local} and import_source is distinct from 'quickbooks' and external_accounting_id is not null`,{external_accounting_id:null,qb_invoice_id:null,qb_sync_status:'pending',qb_last_error:null,sync_error:null,synced_at:null,sync_status:'pending'});
    add('accountingSyncJobs',sql`${local} and provider='quickbooks'`);
    if(qb.disconnectOAuth)add('oauthConnections',sql`${local} and provider='quickbooks'`);
  }
  return list;
}

export async function guardMutation(tx:StaffOperationTransaction,table:string,event:number,inspectCancellation=false){
  const oid=`public.${table}`;
  await tx.execute(sql`lock table ${relation(table)} in row exclusive mode nowait`);
  const plain=await tx.execute(sql`select 1 from pg_class where oid=to_regclass(${oid}) and relkind='r' and not relhassubclass and not relhasrules and not relrowsecurity`);
  if(!plain.rows.length)reject(`Unmodeled relation ${table}; no changes made.`);
  const triggers=await tx.execute(sql`select t.tgname,t.tgtype,t.tgenabled,t.tgqual is null as unconditional,p.proconfig,
    encode(sha256(convert_to(replace(p.prosrc,chr(13)||chr(10),chr(10)),'UTF8')),'hex') as body
    from pg_trigger t join pg_proc p on p.oid=t.tgfoid where tgrelid=to_regclass(${oid}) and not tgisinternal and tgenabled<>'D' and (tgtype::int & ${event})<>0`);
  let cancellation:'order'|'pill'|undefined;
  for(const t of triggers.rows){
    // Migration 0257's two deletion triggers have reviewed write semantics. Any drift requires review.
    const order=table==='orders' && t.tgname==='invalidate_order_status_notification' && t.tgtype===27 && t.body==='f1e8d7acc5625ab8bb7278883aa004f55407c7d050525ffdcedfc3c1bd4c146a';
    const pill=table==='order_status_pills' && t.tgname==='invalidate_status_pill_notification' && t.tgtype===25 && t.body==='6e54cff7a457c284d7d6b1322da4620cd2e720c2da774171ac2f5439a97014bc';
    if(!inspectCancellation || event!==8 || !t.unconditional || t.proconfig || !['A','O'].includes(String(t.tgenabled)) || (!order&&!pill))throw new StaffOperationError(409,`Unmodeled trigger on ${table}; no changes made.`);
    await tx.execute(sql`lock table public.invoice_email_delivery_jobs in share row exclusive mode nowait`);
    await guardMutation(tx,'invoice_email_delivery_jobs',16);
    cancellation=order?'order':'pill';
  }
  return cancellation;
}

export async function tenantResetManifest(tx:StaffOperationTransaction,org:string,options?:Options) {
  // The connection owns these relations. No permanent state and no shared name across
  // preview/revalidation/execution, which may all run within one transaction.
  const prefix='reset_'+randomUUID().replaceAll('-','');
  const temp=(suffix:string)=>sql`pg_temp.${sql.identifier(prefix+suffix)}`;
  const entries=temp('_rows'), edges=temp('_edges');
  await tx.execute(sql`create temporary table ${entries} (seq bigint generated always as identity primary key, kind integer not null,
    tbl text not null, rel oid not null, slot tid not null, version text not null, id text not null, tenant text, unique(tbl,slot)) on commit drop`);
  await tx.execute(sql`create temporary table ${edges} (parent bigint not null, child bigint not null, primary key(child,parent)) on commit drop`);
  const specs=mutations(org,options);
  const groups:{kind:number;table:string;count:number;action:string;fields?:Record<string,string|null>}[]=[];
  let total=0;
  const collect=async(kind:number)=>{
    const {key,where,set}=specs[kind];
    const table=tableName(key),row=sql.identifier(table);
    const inserted=await tx.execute(sql`insert into ${entries}(kind,tbl,rel,slot,version,id,tenant)
      select ${kind},${table},tableoid,ctid,xmin::text,coalesce(to_jsonb(${row})->>'id',ctid::text),
        coalesce(to_jsonb(${row})->>'organization_id',to_jsonb(${row})->>'org_id') from ${relation(table)} where ${where} order by ctid for update`);
    if(inserted.rowCount){groups.push({kind,table,count:inserted.rowCount,action:set?'update':'delete',...(set&&{fields:set})});total+=inserted.rowCount;}
  };
  for(let kind=0;kind<specs.length;kind++)await collect(kind);
  // Apply reviewed delivery cancellations before deleting either triggering root. The old
  // native writer removed pills before orders; that fixes the reason when both own a job.
  const triggers:{kind:number;column:string}[]=[];
  for(const group of groups){
    const trigger=await guardMutation(tx,group.table,group.fields?16:8,true);
    if(trigger)triggers.push({kind:group.kind,column:trigger==='pill'?'status_pill_id':'status_order_id'});
  }
  for(const {kind,column} of triggers){
    const where=sql`organization_id=${org} and delivery_type='order_status' and ${sql.identifier(column)} in (select id from ${entries} where kind=${kind})
      and (status in ('queued','retrying') or (status='processing' and metadata->>'queueStage' is distinct from 'provider_submitting'))
      and not exists(select 1 from ${entries} e where e.tbl='invoice_email_delivery_jobs' and e.slot=invoice_email_delivery_jobs.ctid)`;
    const set={status:'canceled',failure_reason:column==='status_pill_id'?'Status notification eligibility or rule changed.':'Order status or recipient changed.',claim_expires_at:null,updated_at:'transaction timestamp'};
    await collect(specs.push({key:'invoiceEmailDeliveryJobs',where,set,transactionTime:true})-1);
  }
  for(const {kind,column} of triggers){
    await tx.execute(sql`insert into ${edges} select root.seq,job.seq from ${entries} root join public.invoice_email_delivery_jobs j on j.organization_id=${org} and j.${sql.identifier(column)}=root.id
      join ${entries} job on job.tbl='invoice_email_delivery_jobs' and job.slot=j.ctid where root.kind=${kind} on conflict do nothing`);
  }
  if((await tx.execute(sql`select 1 from ${entries} where tenant<>${org} limit 1`)).rows.length)reject('Cross-tenant dependency; no changes made.');
  await tx.execute(sql`analyze ${entries}`);
  await guardMutation(tx,'audit_logs',4);
  for(const {kind,table,fields} of groups){
    const refs=await tx.execute(sql`select n.nspname, c.relname, c.relrowsecurity, jsonb_agg(jsonb_build_array(a.attname,b.attname) order by k.i) as columns
      from pg_constraint f join pg_class c on c.oid=f.conrelid join pg_namespace n on n.oid=c.relnamespace
      cross join lateral generate_subscripts(f.conkey,1) k(i)
      join pg_attribute a on a.attrelid=c.oid and a.attnum=f.conkey[k.i] join pg_attribute b on b.attrelid=f.confrelid and b.attnum=f.confkey[k.i]
      where f.contype='f' and f.confrelid=to_regclass(${`public.${table}`}) group by f.oid,n.nspname,c.relname,c.relrowsecurity order by f.oid`);
    for(const fk of refs.rows){
      const columns=fk.columns as [string,string][];
      if(!columns?.length)reject('Unknown reference columns; no changes made.');
      if(fields && columns.every(([,parent])=>!(parent in fields)))continue;
      if(fk.nspname!=='public'||fk.relrowsecurity)reject('Unmodeled foreign key; no changes made.');
      const matches=sql.join(columns.map(([child,parent])=>sql`c.${sql.identifier(child)}=p.${sql.identifier(parent)}`),sql` and `);
      const childTable=String(fk.relname);
      const join=sql`from ${entries} root join ${relation(table)} p on p.ctid=root.slot
        join ${relation(childTable)} c on ${matches} left join ${entries} child on child.tbl=${childTable} and child.slot=c.ctid and child.rel=c.tableoid`;
      const deletionKinds=groups.filter(g=>g.table===childTable&&g.action==='delete').map(g=>g.kind);
      const known=deletionKinds.length?sql`child.kind in (${sql.join(deletionKinds.map(k=>sql`${k}`),sql`, `)})`:sql`false`;
      if((await tx.execute(sql`select 1 ${join} where root.kind=${kind} and (child.seq is null or not (${known})) limit 1`)).rows.length)
        reject('Unreviewed dependent change; no changes made.');
      if(deletionKinds.length)await tx.execute(sql`insert into ${edges}(parent,child) select root.seq,child.seq ${join}
        where root.kind=${kind} and root.seq<>child.seq on conflict do nothing`);
    }
  }
  const hash=createHash('sha256');hash.update(JSON.stringify(['tenant-reset-v2',org,options??null,groups]));
  const rows:{table:string;id:string;action:string;fields?:Record<string,string|null>}[]=[];
  let last='0';
  for(;;){
    const page=await tx.execute(sql`select seq,kind,rel::text,slot::text,id,version from ${entries} where seq>${last}::bigint order by seq limit ${pageSize}`);
    if(!page.rows.length)break;
    for(const r of page.rows){
      const spec=specs[Number(r.kind)];
      hash.update(JSON.stringify([r.kind,r.rel,r.slot,r.id,r.version])+'\n');
      if(rows.length<sampleSize)rows.push({table:tableName(spec.key),id:String(r.id),action:spec.set?'update':'delete',...(spec.set&&{fields:spec.set})});
      last=String(r.seq);
    }
  }
  return {entries,edges,temp,specs,groups,rows,total,digest:hash.digest('hex')};
}

export async function applyResetManifest(tx:StaffOperationTransaction,manifest:Awaited<ReturnType<typeof tenantResetManifest>>){
  const {entries,edges,temp,specs,total}=manifest, todo=temp('_todo');
  await tx.execute(sql`create temporary table ${todo} (seq bigint primary key, blockers bigint not null) on commit drop`);
  await tx.execute(sql`insert into ${todo} select r.seq,count(e.child) from ${entries} r left join ${edges} e on e.parent=r.seq group by r.seq`);
  await tx.execute(sql`create index on ${todo}(seq) where blockers=0`);
  const deletedCounts:Record<string,number>={};
  let applied=0;
  while(applied<total){
    const batch=await tx.execute(sql`select r.seq,r.kind from ${entries} r join (select seq from ${todo} where blockers=0 order by seq limit ${pageSize}) ready using(seq)`);
    if(!batch.rows.length)reject('Cyclic reset dependency; no changes made.');
    const seqs=(ids:typeof batch.rows)=>sql.join(ids.map(r=>sql`${r.seq}::bigint`),sql`, `);
    for(const kind of Array.from(new Set(batch.rows.map(r=>Number(r.kind))))){
      const selected=batch.rows.filter(r=>Number(r.kind)===kind),{key,set,transactionTime}=specs[kind],tbl=relation(tableName(key));
      const predicate=sql`r.seq in (${seqs(selected)}) and t.tableoid=r.rel and t.ctid=r.slot and t.xmin::text=r.version`;
      const changed=await tx.execute(set?sql`update ${tbl} t set ${sql.join(Object.entries(set).map(([c,v])=>sql`${sql.identifier(c)}=${transactionTime&&c==='updated_at'?sql`now()`:sql`${v}`}`),sql`, `)} from ${entries} r where ${predicate}`:
        sql`delete from ${tbl} t using ${entries} r where ${predicate}`);
      if(changed.rowCount!==selected.length)reject('Reset manifest is stale.');
      if(!set)deletedCounts[key]=(deletedCounts[key]??0)+selected.length;
    }
    const ids=seqs(batch.rows);
    await tx.execute(sql`delete from ${todo} where seq in (${ids})`);
    await tx.execute(sql`update ${todo} t set blockers=t.blockers-d.n from (select parent,count(*) n from ${edges} where child in (${ids}) group by parent) d where t.seq=d.parent`);
    applied+=batch.rows.length;
  }
  return deletedCounts;
}
