import assert from 'node:assert/strict';
import {mock} from 'node:test';
import {PgDialect} from 'drizzle-orm/pg-core';
import {users} from '../../shared/schema';
import {db} from '../../server/db';
import {staffActorFromRequest,staffOperationsFor,StaffOperationError} from '../../server/operations';
import {membershipFixture} from './membership-fixture';

// Browser-facing paths and handlers, not inferred from registry transports.
const specs=[
 ['GET','/orgs','organizations.list','operator','platformReads.organizations.nativeRead'],
 ['GET','/orgs/:organizationId/configuration-copy-preview','configuration.preview','admin','platformReads.preview.nativeRead'],
 ['GET','/organization-copy-jobs','copy_jobs.list','admin','platformReads.jobs.nativeRead'],
 ['GET','/organization-copy-jobs/:jobId','copy_jobs.get','admin','platformReads.job.nativeRead'],
 ['GET','/customer-contact-migrations/qb-source/status','migrations.source_status','operator','platformReads.status.nativeRead'],
 ['GET','/customer-contact-migrations','migrations.list','operator','platformReads.batches.nativeRead'],
 ['GET','/customer-contact-migrations/:batchId','migrations.get','operator','platformReads.batch.nativeRead'],
 ['GET','/customer-contact-migrations/:batchId/report/:kind','migrations.report','operator','platformReads.report.nativeRead'],
 ['PATCH','/orgs/:orgId','organizations.update','operator','editPlatformOrganization',{organizationId:'org',name:'Updated'}],
 ['POST','/orgs','organizations.create','admin','provisionOrganization',{name:'Fixture',slug:'fixture',ownerEmail:'owner@example.test'}],
 ['POST','/organization-copy-jobs/:jobId/retry','copy_jobs.retry','admin','retryPlatformCopy',{jobId:'job'}],
 ['POST','/customer-contact-migrations','migrations.stage_snapshot','operator','createPlatformMigrationBatch'],
 ['POST','/customer-contact-migrations/:batchId/review-decision','migrations.review','operator','reviewPlatformMigration'],
 ['POST','/customer-contact-migrations/:batchId/finalize','migrations.finalize','operator','finalizePlatformMigration',{organizationId:'org',batchId:'batch'}],
 ['POST','/orgs/:orgId/finalize-delete','organizations.finalize_delete','admin','transitionPlatformOrganization:finalize-delete',{organizationId:'org'}],
 ['POST','/orgs/:orgId/restore','organizations.restore','admin','transitionPlatformOrganization:restore',{organizationId:'org'}],
] as const;

export async function platformAuthority(app:any){
  const registry=staffOperationsFor(app),userId='owner-probe',org='tenant-probe',dialect=new PgDialect();let admin=false,developer=false,stored:any,lookups=0;
  const member=membershipFixture(userId,org,()=>({role:'owner',active:true}));
  const select=(fields:any)=>{if(!fields?.admin&&!fields?.lastLoginAt)return member(fields);
    return {from(table:any){assert.equal(table,users);return {where(w:any){const q=dialect.sqlToQuery(w);assert.deepEqual(q.params,[userId]);assert.match(q.sql,/"users"\."id" = \$1/);return {limit(n:number){assert.equal(n,1);lookups++;const rows=[{admin,developer,accountType:'INTERNAL_USER',role:'employee',lastLoginAt:null}];return Object.assign(rows,{for:(s:string)=>{assert.equal(s,'share');return rows;}});}};}};}};};
  const dbRead=mock.method(db,'select',select);const tx:any={select};
  const router=app._router.stack.find((l:any)=>l.handle?.stack?.some((s:any)=>s.route?.path==='/bootstrap-admin')).handle;
  const records=[];
  try{for(const tuple of specs){const [method,path,name,role,selector]=tuple,step=tuple.length===6,id='platform.'+name;
    const matches=router.stack.filter((s:any)=>s.route?.methods[method.toLowerCase()]&&s.route.path===path);assert.equal(matches.length,1,path);
    const layers=matches[0].route.stack,stepGate=layers.find((s:any)=>s.handle.name==='requireStepUp');assert.equal(!!stepGate,step,path);
    stored={passport:{user:userId},platformReauthAt:Date.now()};
    const req:any={user:{id:userId,isPlatformAdmin:true},organizationId:org,actorOrgRole:'owner',get:()=>null,isAuthenticated:()=>true,sessionID:'sid',path,session:stored,sessionStore:{get:(sid:string,cb:Function)=>{assert.equal(sid,'sid');cb(null,stored);}}};
    const actor=staffActorFromRequest(req);
    const gate=async(fn:Function)=>{let code=0,next=0;await fn(req,{status(n:number){code=n;return this;},json(){}},()=>next++);assert.ok((code===0)===(next===1));return code;};
    const dispatch=(a:any,body:any)=>method==='GET'?registry.readWithReceipt(id,a,body):registry.execute(id,a,body,tx);
    const rejected=(promise:Promise<any>,status:number)=>assert.rejects(promise,(e:any)=>e instanceof StaffOperationError&&e.status===status,`${id} expected ${status}`);
    for(const flags of [[false,false],[false,true],[true,false],[false,false]]){
      [admin,developer]=flags;const allow=admin||role==='operator'&&developer;
      let before=lookups;assert.equal(await gate(layers[0].handle),allow?0:404);assert.ok(lookups>before);before=lookups;
      if(allow)await registry.inspect(id,actor);else await rejected(registry.inspect(id,actor),404);assert.ok(lookups>before);before=lookups;
      // Reaching the strict input validator is distinct from successfully performing the effect.
      await rejected(dispatch(actor,{__notAnInput:true}),allow?400:404);assert.ok(lookups>before);
    }
    admin=true;developer=false;
    for(const state of [null,{passport:{user:'other'}},{passport:{user:userId},cookie:{expires:new Date(0)}},{passport:{user:userId},developerPortalImpersonation:{}}]){stored=state;await rejected(dispatch(actor,{}),404);}
    stored={passport:{user:userId},platformReauthAt:Date.now()};req.session=stored;
    await rejected(dispatch({...actor,platformSession:undefined},{}),404);await rejected(dispatch({...actor,organizationId:'other'},{}),403);
    if(step){for(const stamp of [0,Date.now()+600000]){stored.platformReauthAt=stamp;assert.equal(await gate(stepGate.handle),401);await rejected(dispatch(actor,tuple[5]),401);}stored.platformReauthAt=Date.now();assert.equal(await gate(stepGate.handle),0);}
    records.push({transport:method+' /api/platform'+path,id,role,selector,stepUp:step,kind:method==='GET'?'read':'protected',scope:'authority and selector only; not effect parity'});
  }}finally{dbRead.mock.restore();}return records;
}
