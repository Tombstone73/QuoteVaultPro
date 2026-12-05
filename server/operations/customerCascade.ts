import {sql} from 'drizzle-orm';
import {db} from '../db';
import {StaffOperationError,type StaffOperationTransaction} from './index';

// Inspect declared PostgreSQL effects, never execute a speculative DELETE to discover them.
export async function customerDeleteEffects(organizationId:string,customerId:string,tx?:StaffOperationTransaction, referencesOnly=false){
  const runner=tx??db;
  const unsupported=(why:string)=>new StaffOperationError(409,`Customer deletion requires native review: ${why}.`);
  const effects:Array<{table:string,id:string,action:'delete'|'clear',column:string,previous:string,next:null}>=[];
  const stamps:string[]=[];
  const seen=new Set<string>();
  const walk=async(table:string,id:string)=>{
    const node=`${table}:${id}`;if(seen.has(node))return;seen.add(node);
    const tableOid=`public.${table}`;
    const triggers=await runner.execute(sql`select 1 from pg_trigger where tgrelid=to_regclass(${tableOid}) and not tgisinternal and tgenabled<>'D' and (tgtype::int & 8)<>0 limit 1`);
    if(!referencesOnly && triggers.rows.length)throw unsupported('custom delete trigger');
    const refs=await runner.execute(sql`select n.nspname as ns,t.relname as tbl,k.attname as col,parentkey.attname as parent_col,cardinality(f.conkey) as arity,f.confdeltype as action
      from pg_constraint f join pg_class t on t.oid=f.conrelid join pg_namespace n on n.oid=t.relnamespace join pg_attribute k on k.attrelid=t.oid and k.attnum=f.conkey[1]
      join pg_attribute parentkey on parentkey.attrelid=f.confrelid and parentkey.attnum=f.confkey[1] where f.contype='f' and f.confrelid=to_regclass(${tableOid}) order by n.nspname,t.relname,k.attname`);
    for(const ref of refs.rows){
      if(ref.ns!=='public'||ref.arity!==1||ref.parent_col!=='id'||typeof ref.tbl!=='string'||typeof ref.col!=='string')throw unsupported('unmodeled foreign key');
      const rows=await runner.execute(sql`select to_jsonb(r)->>'id' as id,to_jsonb(r)->>'organization_id' as org,
        encode(sha256(convert_to(to_jsonb(r)::text,'UTF8')),'hex') as stamp from public.${sql.identifier(ref.tbl)} r where ${sql.identifier(ref.col)}=${id}
        order by to_jsonb(r)->>'id' limit 101 ${tx?sql`for update`:sql``}`);
      if(!rows.rows.length)continue;
      if(!referencesOnly&&ref.action!=='c'&&ref.action!=='n')throw unsupported('dependent records restrict deletion');
      if(!referencesOnly&&ref.action==='n'){
        const triggers=await runner.execute(sql`select 1 from pg_trigger where tgrelid=to_regclass(${`public.${ref.tbl}`}) and not tgisinternal and tgenabled<>'D' and (tgtype::int & 16)<>0 limit 1`);
        if(triggers.rows.length)throw unsupported('custom update trigger');
      }
      for(const r of rows.rows){
        if(typeof r.id!=='string'||(r.org && r.org!==organizationId))throw unsupported('unscoped dependency');
        if(effects.length>=100)throw unsupported('more than 100 related effects');
        effects.push({table:ref.tbl,id:r.id,action:ref.action==='c'?'delete':'clear',column:ref.col,previous:id,next:null});stamps.push(String(r.stamp));
        if(!referencesOnly&&ref.action==='c')await walk(ref.tbl,r.id);
      }
    }
  };
  await walk('customers',customerId);return {effects,stamps};
}
