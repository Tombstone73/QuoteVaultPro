import {expect,jest,test} from '@jest/globals';
import { StaffOperationRegistry, staffActorFromRequest } from '../operations';
import { withinPlatformWindow } from '../services/platformSessionAuthority';
import express from 'express';
import request from 'supertest';
import {PgDialect} from 'drizzle-orm/pg-core';
import {users,customerContactImportBatches,customers} from '@shared/schema';

const org = 'a5ee8ce6-5a92-4ce8-bd2b-d73caccecbbb';
const user = {admin:false,developer:false,accountType:'INTERNAL_USER',role:'employee',lastLoginAt:null};
const select = {from:()=>select,where:()=>select,limit:()=>Object.assign([user],{for:()=>[user]})};
let transactionFixture:any;
jest.unstable_mockModule('../db',()=>({db:{select:()=>select,transaction:async(work:Function)=>work(transactionFixture)}}));
const list = jest.fn(async()=>[{id:org,name:'Fixture organization'}]);
const job = jest.fn(async()=>({id:org,status:'failed',errorDetails:{internal:'hidden'}}));
const target = {id:org,slug:'fixture',name:'Fixture',isArchived:false};
const loadTarget = jest.fn(async()=>target);
const update = jest.fn(async()=>({previous:target,organization:{...target,name:'Updated'}}));
jest.unstable_mockModule('../services/organizationEditorService',()=>({OrganizationEditorError:class extends Error{},getEditableOrganizations:list,loadEditableOrganization:loadTarget,updateOrganizationForPlatform:update}));
const retry=jest.fn(async()=>({status:'completed',destinationOrganizationId:org}));
jest.unstable_mockModule('../services/organizationConfigurationCopyService',()=>({configurationCopyRevision:async()=>'revision',OrganizationConfigurationCopyError:class extends Error{},copyOrganizationConfiguration:jest.fn(),retryConfigurationCopyJob:retry,getConfigurationCopyPreview:job,getConfigurationCopyJob:job,listRecentConfigurationCopyJobs:async()=>[await job()]}));
jest.unstable_mockModule('../services/bootstrapAdminService',()=>({bootstrapAdminBodySchema:{},bootstrapPlatformAdmin:jest.fn()}));
const token='b'.repeat(64),create=jest.fn(async()=>({orgId:org,ownerEmail:'fixture@example.test',slug:'fixture',inviteToken:token}));
jest.unstable_mockModule('../services/orgOnboardingService',()=>({createOrgWithInvite:create,slugify:()=> 'fixture',DuplicateInviteError:class extends Error{}}));
jest.unstable_mockModule('../services/productionMapService',()=>({assertProductionMapReady:jest.fn(),ensureProductionMapForOrg:jest.fn()}));
const critical=jest.fn(),notify=jest.fn();
jest.unstable_mockModule('../services/devNotify',()=>({notifyDevCritical:critical,notifyDev:notify}));
const stage=jest.fn(async()=>({batch:{id:'new-batch'},summary:{}}));
const batch={id:'batch',status:'ready_to_finalize'},migrationData={batch,companyRows:[{id:'row',selectedCustomerId:null,proposedChangesJson:{companyName:'Fixture'}}],contactRows:[],relationshipRows:[],finalizePreview:{remainingUnresolved:0}};
const applyReviewDecision=jest.fn(),finalizeBatch=jest.fn(async()=>({counts:{newCompaniesCreated:1}}));
jest.unstable_mockModule('../services/customerContactMigration/service',()=>({firstCandidateId:()=>null,isFinalizedCustomerContactBatch:()=>false,CustomerContactMigrationService:class {createBatch=stage;getBatch=async()=>migrationData;applyReviewDecision=applyReviewDecision;finalizeBatch=finalizeBatch;},customerContactMigrationService:{getQuickBooksSourceStatus:async()=>({connected:true,lastOAuthErrorDescription:'hidden'})}}));
const {platformReads}=await import('../operations/platform');
const {platformOrganizationEdit}=await import('../operations/platformOrganizationEdit');
const {registerPlatformRoutes}=await import('../routes/platform');
const {staffOperationsFor}=await import('../operations');
const {withOperationalEventScope}=await import('../services/operationalDependencyEvents');
const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
const {consumeOwnerInvite}=await import('../operations/ownerInviteDelivery');

test('mounted HTTP and confirmed writer share provisioning quota, targets, audit, and literal finalization checks',async()=>{
  const app=express();app.use(express.json());let fresh=true;
  app.use((req,_res,next)=>{Object.assign(req,{user:{id:'http-staff'},isAuthenticated:()=>true,session:{platformReauthAt:fresh?Date.now():0}});next();});registerPlatformRoutes(app);
  const ops=staffOperationsFor(app),submitted={name:'Fixture',slug:'fixture',ownerEmail:'fixture@example.test'};
  const actor={userId:'http-staff',organizationId:'tenant',organizationRole:'member',permissions:['assistant.internal_staff'],ipAddress:'::ffff:127.0.0.1',
    platformSession:async(_scope:any,role:string,step=false)=>!!(user.admin||(role==='operator'&&user.developer))&&(!step||fresh)};
  const dialect=new PgDialect(),audit=jest.fn();
  const tx:any={insert:()=>({values:audit}),update:()=>({set:()=>({where:()=>{}})}) ,select:(shape:any)=>({from:(table:any)=>({where:(where:any)=>{
    if(table===customerContactImportBatches)return {for:()=>[batch]};if(shape.revision)return [{revision:'v1'}];
    if(table===customers)return dialect.sqlToQuery(where).params.includes('local-customer')?[{id:'local-customer'}]:[];
    return {limit:()=>[]};}})})};transactionFixture=tx;
  const go=(id:string,input:any,humanChallenge?:string)=>ops.execute(id,actor,input,tx,{humanChallenge});
  const post=(path:string,body:any)=>request(app).post('/api/platform'+path).send(body);
  user.developer=false;user.admin=false;
  await post('/orgs',submitted).expect(404);await expect(go('platform.organizations.create',submitted)).rejects.toMatchObject({status:404});
  user.developer=true;await post('/organization-copy-jobs/fixture/retry',{}).expect(404);await expect(go('platform.copy_jobs.retry',{jobId:'fixture'})).rejects.toMatchObject({status:404});
  user.admin=true;fresh=false;
  await post('/orgs',submitted).expect(401);await expect(go('platform.organizations.create',submitted)).rejects.toMatchObject({status:401});fresh=true;
  const native=await post('/orgs',submitted).expect(201);expect(native.body.data.inviteLink).toMatch(/\/accept-invite\?token=b{64}$/);expect(native.headers['cache-control']).toContain('no-store');
  const handle=await go('platform.organizations.create',submitted);expect(JSON.stringify(handle)).toBe('{}');expect(consumeOwnerInvite(handle)).toBe('/accept-invite?token='+token);expect(consumeOwnerInvite(handle)).toBeUndefined();
  for(let n=0;n<3;n++)await post('/orgs',submitted).expect(201);
  await expect(go('platform.organizations.create',submitted)).rejects.toMatchObject({status:429});await post('/orgs',submitted).expect(429);expect(create).toHaveBeenCalledTimes(5);expect(JSON.stringify(audit.mock.calls)).not.toContain(token);
  await post('/organization-copy-jobs/fixture/retry',{}).expect(200);await go('platform.copy_jobs.retry',{jobId:'fixture'});expect(retry.mock.calls).toHaveLength(2);
  user.admin=false;const target={organizationId:org,batchId:'batch'},review={organizationId:org,recordType:'company',recordId:'row',action:'choose_existing',selectedEntityId:'local-customer'},url='/customer-contact-migrations/batch';
  await post(url+'/review-decision',{...review,selectedEntityId:'foreign'}).expect(409);await expect(go('platform.migrations.review',{...target,...review,selectedEntityId:'foreign'})).rejects.toMatchObject({status:409});
  await post(url+'/review-decision',review).expect(200);await go('platform.migrations.review',{...target,...review});expect(applyReviewDecision.mock.calls[0]).toEqual(applyReviewDecision.mock.calls[1]);
  await post(url+'/finalize',{organizationId:org,confirmation:'finalize'}).expect(400);await expect(go('platform.migrations.finalize',target,'finalize')).rejects.toMatchObject({status:400});
  fresh=false;await post(url+'/finalize',{organizationId:org,confirmation:'FINALIZE'}).expect(401);await expect(go('platform.migrations.finalize',target,'FINALIZE')).rejects.toMatchObject({status:401});fresh=true;
  await post(url+'/finalize',{organizationId:org,confirmation:'FINALIZE'}).expect(200);await go('platform.migrations.finalize',target,'FINALIZE');expect(finalizeBatch.mock.calls[0]).toEqual(finalizeBatch.mock.calls[1]);
  user.developer=false;
});

test('tenant owner cannot discover, inspect or dispatch even with cached platform flags; browser session and database changes govern release',async()=>{
  const ops = new StaffOperationRegistry();
  for(const entry of Object.values(platformReads)) ops.register(entry.operation);
  let stored:any={passport:{user:'staff'}};
  const req:any={user:{id:'staff',isPlatformAdmin:true},organizationId:'tenant',orgRole:'owner',get:()=>'',isAuthenticated:()=>true,sessionID:'fixture',sessionStore:{get:(_sid:string,cb:Function)=>cb(null,stored)}};
  const actor=staffActorFromRequest(req);
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:ops});
  const context:any={actor,scope:{organizationId:actor.organizationId,userId:actor.userId},permissions:['assistant.internal_staff'],conversationId:'fixture'};
  const dispatch=(operation:string)=>gateway.execute({toolName:'application.dispatch',context,arguments:{operation,arguments:{}}});
  expect(await dispatch('platform.organizations.list')).toEqual(await dispatch('unregistered.operation'));
  expect(await ops.discover(actor)).toEqual([]);
  for(const {operation} of Object.values(platformReads)) {
    await expect(ops.inspect(operation.id,actor)).rejects.toMatchObject({status:404});
    await expect(ops.readWithReceipt(operation.id,actor,{arbitrary:true})).rejects.toMatchObject({status:404});
  }
  expect(list).not.toHaveBeenCalled(); expect(job).not.toHaveBeenCalled();
  user.developer=true;
  const {receipt}=await ops.readWithReceipt('platform.organizations.list',actor,{});
  await ops.verifyReadReceipt('platform.organizations.list',actor,receipt);
  expect((await ops.readWithReceipt('platform.migrations.source_status',actor,{organizationId:org})).data).toMatchObject({connected:true});
  await expect(ops.read('platform.configuration.preview',actor,{organizationId:org})).rejects.toMatchObject({status:404});
  await expect(ops.read('platform.copy_jobs.get',actor,{jobId:org})).rejects.toMatchObject({status:404});
  user.admin=true;
  for(const [id,args] of [['platform.copy_jobs.get',{jobId:org}],['platform.copy_jobs.list',{limit:10}],['platform.configuration.preview',{organizationId:org}]] as const) {
    const result=await ops.readWithReceipt(id,actor,args); expect(result.receipt).toBeTruthy(); await ops.verifyReadReceipt(id,actor,result.receipt);
  }
  await expect(ops.read('platform.organizations.list',actor,{where:{}})).rejects.toMatchObject({status:400});
  for(stored of [null,{passport:{user:'other'}},{passport:{user:'staff'},cookie:{expires:new Date(0)}},{passport:{user:'staff'},developerPortalImpersonation:{}}]) {
    await expect(ops.verifyReadReceipt('platform.organizations.list',actor,receipt)).rejects.toMatchObject({status:404});
  }
  stored={passport:{user:'staff'}};user.admin=false;user.developer=false;
  await expect(ops.verifyReadReceipt('platform.organizations.list',actor,receipt)).rejects.toMatchObject({status:404});
});

test('step-up windows reject expired and future timestamps',()=>{
  expect(withinPlatformWindow(1001,600000,1000)).toBe(false);
  expect(withinPlatformWindow(1000,600000,601000)).toBe(false);
  expect(withinPlatformWindow(1000,600000,600999)).toBe(true);
});

test('mounted native browser guards hide all platform transports from tenant-only staff before target validation or step-up',async()=>{
  const app:any={use:jest.fn()}; registerPlatformRoutes(app);
  const ops=staffOperationsFor(app),router=app.use.mock.calls[0][1];
  const req:any={user:{id:'staff',isPlatformAdmin:true},isAuthenticated:()=>true,query:{},params:{}};
  const res:any={json:jest.fn(),status:jest.fn().mockReturnThis()};
  for(const {route} of router.stack){
    if(['/reauth','/bootstrap-admin'].includes(route.path))continue;
    const next=jest.fn();await route.stack[0].handle(req,res,next);
    expect(next).not.toHaveBeenCalled();expect(res.status).toHaveBeenLastCalledWith(404);expect(res.json).toHaveBeenLastCalledWith({message:'Not Found'});
  }
  expect(ops.coverage()).toHaveLength(16);
  user.developer=true;
  const actor={organizationId:'tenant',userId:'staff',organizationRole:'member',permissions:[],platformSession:async(_a:any,role:string)=>role==='operator'};
  for (const id of ['platform.organizations.restore','platform.organizations.finalize_delete']) {
    await expect(ops.preview(id,actor,{organizationId:org})).rejects.toMatchObject({status:404});
  }
  user.developer=false;
});

test('lifecycle contracts lock the target, enforce the native transition and audit and notify only on success',async()=>{
  const app:any={use:jest.fn()};registerPlatformRoutes(app);const ops=staffOperationsFor(app);
  const actor={organizationId:'tenant',userId:'staff',organizationRole:'member',permissions:[],platformSession:async()=>true};
  const row={id:org,slug:'fixture',name:'Fixture',deleteState:'active'}, writes:any[]=[];
  const q:any={from:()=>q,where:()=>q,for:()=>[row]};
  const tx:any={select:()=>q,update:()=>({set:(values:any)=>({where:()=>Object.assign(row,values)})}),insert:()=>({values:(v:any)=>writes.push(v)})};
  const run=(id:string)=>withOperationalEventScope(()=>ops.execute(id,actor,{organizationId:org},tx));
  await expect(run('platform.organizations.finalize_delete')).rejects.toMatchObject({status:409,code:'ORG_NOT_PENDING_DELETE'});
  await expect(run('platform.organizations.restore')).rejects.toMatchObject({status:409,code:'ORG_ALREADY_ACTIVE'});
  expect(writes).toHaveLength(0);row.deleteState='pending_delete';
  await expect(run('platform.organizations.finalize_delete')).resolves.toMatchObject({deleteState:'soft_deleted'});
  expect(critical).toHaveBeenCalledTimes(1);
  await expect(run('platform.organizations.restore')).resolves.toMatchObject({deleteState:'active'});
  expect(notify).toHaveBeenCalledTimes(1);expect(writes.map(w=>w.actionType??w.action)).toEqual(['org.delete.finalized','org.delete.finalized','org.delete.restored','org.delete.restored']);
});

test('platform edits check current browser step-up on prepare, GO and receipt, never from submitted fields or tenant role',async()=>{
  const ops=new StaffOperationRegistry();ops.register(platformOrganizationEdit);
  const id=platformOrganizationEdit.id,args={organizationId:org,name:'Updated'};
  const stored:any={passport:{user:'staff'}};
  const actor=staffActorFromRequest({organizationId:'tenant',orgRole:'member',user:{id:'staff'},get:()=>'',isAuthenticated:()=>true,sessionID:'s',sessionStore:{get:(_s:string,cb:Function)=>cb(null,stored)}} as any);
  const audit=jest.fn(),tx:any={select:()=>select,insert:()=>({values:audit})};
  await expect(ops.execute(id,actor,args,tx)).rejects.toMatchObject({status:404});
  user.developer=true;
  await expect(ops.preview(id,actor,args)).rejects.toMatchObject({status:401});
  stored.platformReauthAt=Date.now();
  const preview=await ops.preview(id,actor,args); expect(preview.preview.details).toMatchObject({target,changes:args});
  await expect(ops.preview(id,actor,{...args,isPlatformAdmin:true})).rejects.toMatchObject({status:400});
  stored.platformReauthAt=0;
  await expect(ops.execute(id,{...actor,confirmedReview:{planId:'go',operation:id,version:'1',revision:preview.revision}},args,tx)).rejects.toMatchObject({status:401});
  expect(update).not.toHaveBeenCalled();
  stored.platformReauthAt=Date.now(); await ops.execute(id,actor,args,tx);
  expect(update).toHaveBeenCalledWith({...args,actorUserId:'staff'},tx); expect(audit).toHaveBeenCalledTimes(1);
  stored.passport.user='other'; await expect(ops.authorizeReceipt(id,actor,preview)).rejects.toMatchObject({status:404});
  user.developer=false;
});

test('snapshot staging takes only an existing scoped source, never raw upload data or an injected actor',async()=>{
  const app:any={use:jest.fn()};registerPlatformRoutes(app);const ops=staffOperationsFor(app);
  const actor={userId:'staff',organizationId:'tenant',permissions:[],organizationRole:'member',platformSession:async()=>true};
  const id='platform.migrations.stage_snapshot',args={organizationId:org,quickBooksSourceSnapshotId:'source'};
  const row={id:'source',organizationId:org,count:2,digest:'first'},audit=jest.fn();let found=false;
  const q:any={from:()=>q,where:()=>q,for:()=>found?[row]:[]},tx:any={select:()=>q,insert:()=>({values:audit})};
  await expect(ops.execute(id,actor,args,tx)).rejects.toMatchObject({status:404});
  found=true;
  const first=await ops.preview(id,actor,args,tx);row.digest='changed';
  expect((await ops.preview(id,actor,args,tx)).revision).not.toBe(first.revision);
  for(const extra of [{quickBooksCustomers:[]},{actorUserId:'other'},{infoFloCompanyCsv:'raw'}]) await expect(ops.preview(id,actor,{...args,...extra},tx)).rejects.toMatchObject({status:400});
  expect(stage).not.toHaveBeenCalled();await expect(ops.execute(id,actor,args,tx)).resolves.toEqual({batchId:'new-batch'});
  expect(stage).toHaveBeenCalledWith({...args,actorUserId:'staff'});expect(audit).toHaveBeenCalledTimes(1);
});
