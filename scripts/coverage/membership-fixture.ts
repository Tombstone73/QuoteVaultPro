import assert from 'node:assert/strict';
import {PgDialect} from 'drizzle-orm/pg-core';
import {userOrganizations as m,users,organizations} from '../../shared/schema';

// Single-row offline relational fixture. The real middleware and registry still
// construct their joins/filters and decide whether the projected identity may act.
export function membershipFixture(userId:string,organizationId:string,state:()=>({role:string,active:boolean})){
  const dialect=new PgDialect();
  return (fields?:Record<string,any>)=>{
    const current=fields?.orgRole===m.role,joined:any[]=[];let match=false,filtered=false,activeFilter=false;
    const result=()=>{assert.ok(filtered,'membership query missing WHERE');if(current)assert.deepEqual(joined,[organizations,users]);
      const {role,active}=state();if(!match||activeFilter&&!active)return [];
      const values=new Map<any,unknown>([[m.role,role],[users.role,'user'],[users.accountType,'INTERNAL_USER'],[organizations.deleteState,'active'],[organizations.isArchived,false]]);
      return fields?[Object.fromEntries(Object.entries(fields).map(([k,v])=>{assert.ok(values.has(v),'unexpected membership projection: '+k);return [k,values.get(v)];}))]:[{userId,organizationId,role,isActive:active}];};
    const q:any={from(table:any){assert.equal(table,m);return q;},innerJoin(table:any,on:any){const sql=dialect.sqlToQuery(on).sql;assert.ok(table===organizations||table===users);const target=table===users?'users':'organizations',key=table===users?'user_id':'organization_id';const a=`"${target}"."id"`,b=`"user_organizations"."${key}"`;assert.ok(sql===`${a} = ${b}`||sql===`${b} = ${a}`,sql);joined.push(table);return q;},where(w:any){const {sql,params}=dialect.sqlToQuery(w);
      const value=(table:string,col:string)=>{const hit=sql.match(new RegExp(`"${table}"\\."${col}" = \\$(\\d+)`));assert.ok(hit,`membership query lacks ${table}.${col}`);return params[Number(hit[1])-1];};
      assert.ok(!/\bor\b/i.test(sql),'unexpected disjunction');match=value('user_organizations','user_id')===userId&&value('user_organizations','organization_id')===organizationId;
      // The secondary knowledge role lookup omits this predicate; do not add a
      // fictional restriction there. The registry and tenant queries must have it.
      activeFilter=sql.includes('"user_organizations"."is_active"');
      if(activeFilter||current||fields?.role!==m.role||Object.keys(fields).length!==1)assert.equal(value('user_organizations','is_active'),true);
      if(current){assert.equal(value('organizations','delete_state'),'active');assert.equal(value('organizations','is_archived'),false);}filtered=true;return q;},limit(n:number){assert.equal(n,1);return Promise.resolve(result());},for(lock:string){assert.equal(lock,'share');return Promise.resolve(result());},then(resolve:any,reject:any){return Promise.resolve().then(result).then(resolve,reject);}};
    return q;
  };
}
