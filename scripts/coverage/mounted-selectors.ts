import assert from 'node:assert/strict';
import {mock} from 'node:test';
import {db} from '../../server/db';
import {staffOperationsFor,staffActorFromRequest,StaffOperationError} from '../../server/operations';
import {membershipFixture} from './membership-fixture';
import {customers,customerContacts,customerContactLinks,customerPortalAccess,customerPortalInviteTokens,customerPortalCompanySettings,userOrganizations} from '../../shared/schema';
import {PgDialect} from 'drizzle-orm/pg-core';
import type {Express} from 'express';

// Invoke the actual post-auth handler on the normally registered app. Use invalid
// targets and call through the registry's validation. Never execute a SQL query.
export async function mountedSelectors(app:Express){
  const registry=staffOperationsFor(app), execute=mock.method(registry,'execute');
  let memberRole='member',active=true;
  const select=membershipFixture('selector-user','selector-tenant',()=>({role:memberRole,active}));
  const membership=mock.method(db,'select',select);
  let onboarding=false;const scopedTables=[customers,customerContacts,customerContactLinks,customerPortalAccess,customerPortalInviteTokens,customerPortalCompanySettings];
  const txSelect=(fields?:any)=>({from(table:any){if(table===userOrganizations)return select(fields).from(table);
    assert.ok(onboarding&&scopedTables.includes(table),'unexpected selector repository');return {where(sql:any){const q=new PgDialect().sqlToQuery(sql);assert.match(q.sql,/"organization_id" = \$1/);assert.equal(q.params[0],'selector-tenant');return Promise.resolve([]);}};}});
  const tx=new Proxy({select:txSelect}, {get(target,k){if(k==='select')return target.select;throw Error('Selector probe reached persistence: '+String(k));}});
  const transaction=mock.method(db,'transaction',async(fn:Function)=>fn(tx));
  const records:any[]=[];
  async function sample(path:string,body:any,params:any,role:string,expected:string|null,input:any,expectedStatus?:number){
    memberRole=role;onboarding=expected==='portal.suspend_users';const matches=app._router.stack.filter((l:any)=>l.route?.methods.post && [l.route.path].flat().includes(path));
    assert.equal(matches.length,1,path);
    const start=execute.mock.callCount(),res:any={code:200,status(n:number){this.code=n;return this;},json(){return this;}};
    const request={params,body,user:{id:'selector-user',accountType:'STAFF'},organizationId:'selector-tenant',actorOrgRole:role,orgRole:role,get:()=>null};
    await matches[0].route.stack.at(-1).handle(request,res);
    const calls=execute.mock.calls.slice(start);assert.equal(calls.length,expected?1:0,path+' '+JSON.stringify(body));
    if(expected){const [id,actor,args,transactionArg]=calls[0].arguments;assert.equal(id,expected);assert.equal(actor.organizationId,'selector-tenant');assert.equal(actor.organizationRole,role);assert.equal(actor.userId,'selector-user');assert.deepEqual(args,input);assert.equal(transactionArg,tx);}
    assert.ok(res.code>=400&&res.code<500,`${path}: expected validation or denial, got ${res.code}`);if(expectedStatus)assert.equal(res.code,expectedStatus);
    records.push({method:'POST',path,body,params,role,observedId:expected,input,status:res.code,scope:'post-auth selector only; no persisted write or middleware authority credit'});
  }
  try{
    // Probe the trailing handlers separately from the role guard. Stop at the
    // registry boundary before any provider/settings access; this is selector proof only.
    for(const [path,id,role] of [['/api/ai/capabilities','ai.capabilities','member'],['/api/ai/settings','ai.settings','owner']]){
      const matches=app._router.stack.filter((l:any)=>l.route?.path===path&&l.route.methods.get);assert.equal(matches.length,1);
      const stack=matches[0].route.stack,req:any={user:{id:'selector-user'},actorOrgRole:role,orgRole:role,organizationId:'selector-tenant',get:()=>null};
      let sent:any;const read=mock.method(registry,'read',async()=>({probe:id}));
      try{await stack.at(-1).handle(req,{json(v:any){sent=v;}},()=>assert.fail());assert.deepEqual(sent,{success:true,data:{probe:id}});assert.equal(read.mock.callCount(),1);
        const [target,actor,input]=read.mock.calls[0].arguments;assert.equal(target,id);assert.deepEqual([actor.userId,actor.organizationId,actor.organizationRole,input],['selector-user','selector-tenant',role,{}]);
      }finally{read.mock.restore();}
      records.push({method:'GET',path,role,observedId:id,input:{},scope:'mounted trailing handler selects registry read; no successful service effect credit'});
      if(role==='owner'){
        const gate=stack.at(-2).handle;assert.equal(gate.name,'requireOrgOwnerAdmin');memberRole='member';
        let status=0;const member={...req,actorOrgRole:'member',orgRole:'member'};await gate(member,{status(n:number){status=n;return this;},json(){}},()=>assert.fail('member passed settings guard'));assert.equal(status,403);
        await assert.rejects(registry.read(id,staffActorFromRequest(member),{}),(e:any)=>e instanceof StaffOperationError&&e.status===404);
        records.push({method:'GET',path,role:'member',observedId:null,status,comparedId:id,registryStatus:404,scope:'HTTP and registry both denied before effect'});
        active=false;await assert.rejects(registry.read(id,staffActorFromRequest(member),{}),(e:any)=>e instanceof StaffOperationError&&e.status===403&&e.message==='Current staff membership required');active=true;
      }
    }
    for(const action of ['release','start','pause','complete','cancel'])await sample('/api/production/runs/:runId/transition',{action,reason:'review'},{runId:''},'owner','production.runs.'+action,{runId:'',reason:'review'},400);
    await sample('/api/production/runs/:runId/transition',{action:'unknown'},{runId:''},'owner',null,null);
    await sample('/api/production/runs/:runId/reconcile-canceled-members',{}, {runId:''},'member',null,null,403);
    for(const [suffix,action] of [['approve','approve'],['reject','reject'],['request-changes','request_changes']]){
      const path='/api/quotes/:id/'+suffix,body={reason:'reject-only',notes:'changes-only'};
      await sample(path,body,{id:''},'owner','quotes.'+action,{quoteId:'',...(action==='approve'?{}:{note:action==='reject'?body.reason:body.notes})},400);
      await sample(path,body,{id:''},'member',null,null,403);
    }
    for(const action of ['suspend','activate','disable','cancel-invite'])await sample('/api/customer-portal-access/:accessId/'+action,{accessId:'untrusted'},{accessId:''},'owner','portal.'+action,{accessId:''},400);
    for(const action of ['enable_companies','suspend_portal_users']){
      const body={action,contactIds:[],accessIds:[]};await sample('/api/customer-portal-onboarding/actions',body,{},'owner',action==='enable_companies'?'portal.enable_companies':'portal.suspend_users',body);
    }
    for(const action of ['invite_selected_contacts','invite_all_eligible_contacts','resend_expired_invitations'])await sample('/api/customer-portal-onboarding/actions',{action},{},'owner',null,null,400);
    await sample('/api/customer-portal-onboarding/actions',{action:'unknown'},{},'owner',null,null,400);
    for(const [suffix,action] of [['send','issue'],['issue','issue'],['receive','receive'],['receipts','receive'],['archive-current','archive'],['acknowledge','acknowledge']])await sample('/api/purchase-orders/:id/'+suffix,{}, {id:''},'owner','purchase_orders.'+action,{purchaseOrderId:'',body:{}});
    for(const [path,id,input] of [['/api/customer-portal-access/:accessId/suspend','portal.suspend',{accessId:''}],['/api/purchase-orders/:id/issue','purchase_orders.issue',{purchaseOrderId:'',body:{}}]] as const){
      const route=app._router.stack.find((l:any)=>[l.route?.path].flat().includes(path)&&l.route.methods.post).route;
      const gate=route.stack.at(-2).handle,req:any={organizationId:'selector-tenant',actorOrgRole:'member',orgRole:'member',user:{id:'selector-user',isAdmin:true},get:()=>null};
      assert.match(gate.name,/^requireOrg(AdminOrOwner|OwnerAdmin)$/);
      memberRole='member';
      let status=0,pass=false,registryStatus=0;
      {
        await gate(req,{status(n:number){status=n;return this;},json(){}},()=>{pass=true;});
        assert.ok(!pass&&status===403,path);
        try{await registry.execute(id,staffActorFromRequest(req),input,tx as any);}catch(e){if(!(e instanceof StaffOperationError))throw e;registryStatus=e.status;}
        records.push({method:'POST',path,role:'member',observedId:null,status,comparedId:id,registryStatus,scope:registryStatus===404||registryStatus===403?'both deny before effect':'HTTP gate denies; equivalent registry role denial not established'});
      }
    }
    return records;
  }finally{execute.mock.restore();transaction.mock.restore();membership.mock.restore();}
}
