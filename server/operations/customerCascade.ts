import {sql} from 'drizzle-orm';
import {db} from '../db';
import {StaffOperationError,type StaffOperationTransaction} from './index';

// Inspect declared PostgreSQL effects, never execute a speculative DELETE to discover them.
export async function customerDeleteEffects(organizationId:string,customerId:string,tx?:StaffOperationTransaction, referencesOnly=false){
  return inspectDeleteEffects('customers',organizationId,customerId,tx,referencesOnly);
}

export async function inspectDeleteEffects(root:'customers'|'products'|'orders',organizationId:string,rootId:string,tx?:StaffOperationTransaction, referencesOnly=false, confirming=false){
  const runner=tx??db;
  const unsupported=(why:string)=>new StaffOperationError(409,`${root==='orders'?'Order':root==='products'?'Product':'Customer'} deletion requires native review: ${why}.`);
  const effects:Array<{table:string,id:string,action:'delete'|'clear'|'cancel',column:string,previous:string,next:string|null}>=[];
  const stamps:string[]=[];
  const seen=new Set<string>();
  const walk=async(table:string,id:string)=>{
    const node=`${table}:${id}`;if(seen.has(node))return;seen.add(node);
    const tableOid=`public.${table}`;
    const triggers=await runner.execute(sql`select t.tgname,t.tgtype,t.tgqual is null as unconditional,t.tgenabled,
      encode(sha256(convert_to(replace(p.prosrc,chr(13)||chr(10),chr(10)),'UTF8')),'hex') as body
      from pg_trigger t join pg_proc p on p.oid=t.tgfoid where tgrelid=to_regclass(${tableOid}) and not tgisinternal and tgenabled<>'D' and (tgtype::int & 8)<>0`);
    if(!referencesOnly)for(const trigger of triggers.rows){
      // Migration 0257: deleting an order invalidates unsent status deliveries. A modified or
      // unknown trigger cannot be reviewed by assuming the original function still applies.
      if(root!=='orders'||table!=='orders'||trigger.tgname!=='invalidate_order_status_notification'||trigger.tgtype!==27||!trigger.unconditional||
        !['O','A'].includes(String(trigger.tgenabled))||trigger.body!=='f1e8d7acc5625ab8bb7278883aa004f55407c7d050525ffdcedfc3c1bd4c146a')throw unsupported('custom delete trigger');
      // status_order_id is deliberately not a foreign key. A root row lock alone does not
      // fence inserts here. Only the short confirmation transaction needs this write fence.
      if(confirming)await runner.execute(sql`lock table public.invoice_email_delivery_jobs in share row exclusive mode nowait`);
      const jobs=await runner.execute(sql`select id,status,encode(sha256(convert_to(to_jsonb(j)::text,'UTF8')),'hex') as stamp
        from public.invoice_email_delivery_jobs j where organization_id=${organizationId} and status_order_id=${id} and delivery_type='order_status'
        and (status in ('queued','retrying') or (status='processing' and metadata->>'queueStage' is distinct from 'provider_submitting')) order by id ${tx?sql`for update`:sql``}`);
      if(jobs.rows.length){const custom=await runner.execute(sql`select 1 from pg_trigger where tgrelid='public.invoice_email_delivery_jobs'::regclass and not tgisinternal and tgenabled<>'D' and (tgtype::int & 16)<>0 limit 1`);
        if(custom.rows.length)throw unsupported('custom notification update trigger');}
      for(const job of jobs.rows){effects.push({table:'invoice_email_delivery_jobs',id:String(job.id),action:'cancel',column:'status',previous:String(job.status),next:'canceled'});stamps.push(String(job.stamp));}
    }
    const refs=await runner.execute(sql`select n.nspname as ns,t.relname as tbl,k.attname as col,parentkey.attname as parent_col,cardinality(f.conkey) as arity,f.confdeltype as action
      from pg_constraint f join pg_class t on t.oid=f.conrelid join pg_namespace n on n.oid=t.relnamespace join pg_attribute k on k.attrelid=t.oid and k.attnum=f.conkey[1]
      join pg_attribute parentkey on parentkey.attrelid=f.confrelid and parentkey.attnum=f.confkey[1] where f.contype='f' and f.confrelid=to_regclass(${tableOid}) order by n.nspname,t.relname,k.attname`);
    for(const ref of refs.rows){
      if(ref.ns!=='public'||ref.arity!==1||ref.parent_col!=='id'||typeof ref.tbl!=='string'||typeof ref.col!=='string')throw unsupported('unmodeled foreign key');
      const rows=await runner.execute(sql`select coalesce(to_jsonb(r)->>'id',case when ${ref.tbl}::text='customer_visible_products' then to_jsonb(r)->>${ref.col==='product_id'?'customer_id':'product_id'}::text end) as id,coalesce(to_jsonb(r)->>'organization_id',to_jsonb(r)->>'org_id') as org,
        encode(sha256(convert_to(to_jsonb(r)::text,'UTF8')),'hex') as stamp from public.${sql.identifier(ref.tbl)} r where ${sql.identifier(ref.col)}=${id}
        order by 1 ${tx?sql`for update`:sql``}`);
      if(!rows.rows.length)continue;
      if(!referencesOnly&&ref.action!=='c'&&ref.action!=='n')throw unsupported('dependent records restrict deletion');
      if(!referencesOnly&&ref.action==='n'){
        const triggers=await runner.execute(sql`select 1 from pg_trigger where tgrelid=to_regclass(${`public.${ref.tbl}`}) and not tgisinternal and tgenabled<>'D' and (tgtype::int & 16)<>0 limit 1`);
        if(triggers.rows.length)throw unsupported('custom update trigger');
      }
      for(const r of rows.rows){
        if(typeof r.id!=='string'||(r.org && r.org!==organizationId))throw unsupported('unscoped dependency');
        effects.push({table:ref.tbl,id:r.id,action:ref.action==='c'?'delete':'clear',column:ref.col,previous:id,next:null});stamps.push(String(r.stamp));
        if(!referencesOnly&&ref.action==='c')await walk(ref.tbl,r.id);
      }
    }
  };
  await walk(root,rootId);return {effects,stamps};
}
