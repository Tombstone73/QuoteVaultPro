import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { db, pool } from '../db';
import { accountingSyncJobs as jobs, organizations, users, userOrganizations } from '@shared/schema';
import { StaffOperationRegistry, type StaffOperationActor } from '../operations';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';

// Recovery scans all tenants, so run only on the named disposable database with fake provider modules.
if(new URL(process.env.TEST_DATABASE_URL!).pathname!=='/ph_qb_recovery_test')throw new Error('Disposable QuickBooks recovery database required');
const lookup=jest.fn(async(_org:string,_id:string)=>({raw:'provider-secret'}));
const importInvoices=jest.fn(async(..._args:unknown[])=>({created:1,updated:0,skipped:0,excluded:0,failed:0,importedOpenAr:1,importedHistorical:0}));
const digest='a'.repeat(64);
jest.unstable_mockModule('../quickbooksService',()=>({getActiveConnection:async()=>({id:'conn',companyId:'realm',refreshToken:'provider-secret'}),fetchQBCustomerForInspection:lookup,inspectQBImport:async()=>({rows:[],digest}),importQBInvoicesByIds:importInvoices}));
jest.unstable_mockModule('../services/quickbooksSyncQueueWorker',()=>({}));
let registerQuickBooksControls:typeof import('../operations/quickbooks').registerQuickBooksControls;
const registry=new StaffOperationRegistry();
const mount=()=>registerQuickBooksControls(new StaffOperationRegistry(),async()=>'queue_only');
let recover:()=>Promise<void>;
beforeAll(async()=>{
  process.env.QB_TOKEN_ENCRYPTION_KEY='offline-recovery-test';
  ({registerQuickBooksControls}=await import('../operations/quickbooks'));
  recover=registerQuickBooksControls(registry,async()=>'queue_only');
});
afterAll(async()=>{await pool.end();});

async function actor():Promise<StaffOperationActor> {
  const organizationId=randomUUID(),userId=randomUUID();
  await db.insert(organizations).values({id:organizationId,name:'QB fixture',slug:organizationId});
  await db.insert(users).values({id:userId,accountType:'INTERNAL_USER',isPlatformDeveloper:true});
  await db.insert(userOrganizations).values({organizationId,userId,role:'admin',isActive:true});
  return {organizationId,userId,organizationRole:'admin',permissions:[]};
}
const op='quickbooks.debug_customer';
const args={customerId:'123'};
const importArgs={invoices:[{qbId:'72',classification:'open_ar'}]};
async function staged(a:StaffOperationActor,name=op,request:unknown=args) {
  if(name==='quickbooks.import_invoices'){const review=await withOperationalEventScope(()=>db.transaction(tx=>registry.execute('quickbooks.inspect_import',a,request,tx))) as {jobId:string};request={...request as object,reviewJobId:review.jobId,reviewDigest:digest};}
  let jobId='';
  // Commit GO but discard its process-local after-commit hook, as on process termination.
  await expect(withOperationalEventScope(async()=>{
    const r=await db.transaction(tx=>registry.execute(name,a,request,tx)) as {jobId:string};
    jobId=r.jobId;throw new Error('terminated after commit');
  })).rejects.toThrow('terminated after commit');
  return jobId;
}
async function payload(id:string) {const [r]=await db.select({p:jobs.payloadJson}).from(jobs).where(eq(jobs.id,id));return r?.p;}

if(process.env.QB_RECOVERY_CHILD==='1') {
  test('fresh process recovers committed request from PostgreSQL alone',async()=>{
    const {startSyncWorker,stopSyncWorker}=await import('../workers/syncProcessor');
    try {
      await new Promise<void>((done,fail)=>startSyncWorker(()=>recover().then(done,fail)));
    } finally {stopSyncWorker();}
    expect(lookup).toHaveBeenCalledTimes(1);expect(lookup.mock.calls[0][1]).toBe('123');
  });
} else {
  test('rollback removes submission and schedules no delivery',async()=>{
    const a=await actor();let id='';
    await expect(withOperationalEventScope(()=>db.transaction(async tx=>{
      id=(await registry.execute(op,a,args,tx) as {jobId:string}).jobId;throw new Error('rollback');
    }))).rejects.toThrow('rollback');
    await recover();expect(await payload(id)).toBeUndefined();expect(lookup).not.toHaveBeenCalled();
  });
  test('fresh process can recover without original closure, arguments or credential material',async()=>{
    const a=await actor(),id=await staged(a);
    expect(await payload(id)).toMatchObject({role:'admin',actor:a.userId,state:'staged',request:args});
    expect(JSON.stringify(await payload(id))).not.toContain('provider-secret');
    const env={...process.env,QB_RECOVERY_CHILD:'1'} as NodeJS.ProcessEnv;
    for(const key of ['DATABASE_URL','MIGRATION_DATABASE_URL','DIRECT_DATABASE_URL'])delete env[key];
    execFileSync(process.execPath,['--experimental-vm-modules','node_modules/jest/bin/jest.js','--config','jest.local-postgres.config.js','--runInBand','--runTestsByPath','server/tests/quickBooksSubmissionRecovery.postgres.integration.ts'],{env,timeout:60000,stdio:'pipe'});
    expect(await payload(id)).toMatchObject({state:'completed',result:{found:true}});
    expect(await payload(id)).not.toHaveProperty('request');
    expect(JSON.stringify(await payload(id))).not.toContain('provider-secret');
    const {nativeReply}=await import('../operations/quickbooks');
    expect((await nativeReply(a,id))?.body).toMatchObject({raw:'provider-secret'});
    await expect(nativeReply({...a,userId:randomUUID()},id)).rejects.toThrow('Submission not found');
  },90000);
  test('old claimed imports are fenced, not retried; repeated confirmation returns the original job',async()=>{
    const a=await actor(),id=await staged(a,'quickbooks.import_invoices',importArgs),p=await payload(id) as any;
    await db.update(jobs).set({payloadJson:{...p,state:'claimed',claimedAt:1}}).where(eq(jobs.id,id));
    importInvoices.mockClear();await recover();expect(await payload(id)).toMatchObject({state:'abandoned'});
    const retry=await db.transaction(tx=>registry.execute('quickbooks.import_invoices',a,p.request,tx));
    expect(retry).toMatchObject({jobId:id});expect(importInvoices).not.toHaveBeenCalled();
  });
  test('competing recovery workers cannot reclaim an in-flight or uncertain external attempt',async()=>{
    const a=await actor(),id=await staged(a,'quickbooks.import_invoices',importArgs);importInvoices.mockClear();
    let claimed!:()=>void,release!:()=>void;
    const entered=new Promise<void>(r=>{claimed=r;}),ack=new Promise<void>(r=>{release=r;});
    importInvoices.mockImplementationOnce(async()=>{claimed();await ack;throw new Error('provider accepted; acknowledgement lost');});
    const first=recover();
    try {await entered;expect(await payload(id)).toMatchObject({state:'claimed'});await Promise.all([mount()(),recover()]);}
    finally {release();await first;}
    await recover();expect(importInvoices).toHaveBeenCalledTimes(1);expect(importInvoices.mock.calls[0].slice(0,5)).toEqual([a.organizationId,['72'],'auto',a.userId,{'72':'open_ar'}]);expect(await payload(id)).toMatchObject({state:'uncertain'});
  });
  test('concurrent claimers send once and replay only the completed receipt',async()=>{
    const a=await actor(),id=await staged(a);lookup.mockClear();
    await Promise.all([recover(),mount()(),mount()()]);await recover();
    expect(lookup.mock.calls).toEqual([[a.organizationId,args.customerId]]);expect(await payload(id)).toMatchObject({state:'completed'});
  });
  test.each(['inactive','developer revoked','changed request'] as const)('%s prevents restart delivery',async failure=>{
    const a=await actor(),id=await staged(a);lookup.mockClear();
    if(failure==='inactive')await db.update(userOrganizations).set({isActive:false}).where(eq(userOrganizations.userId,a.userId));
    if(failure==='developer revoked')await db.update(users).set({isPlatformDeveloper:false}).where(eq(users.id,a.userId));
    if(failure==='changed request')await db.update(jobs).set({payloadJson:{...(await payload(id) as object),request:{customerId:'456'}}}).where(eq(jobs.id,id));
    await recover();expect(lookup).not.toHaveBeenCalled();expect(await payload(id)).toMatchObject({state:'stale'});
  });
  test('active membership in another tenant cannot substitute for a demoted original tenant admin',async()=>{
    const a=await actor(),other=await actor(),id=await staged(a,'quickbooks.import_invoices',importArgs);
    await db.update(userOrganizations).set({role:'member'}).where(eq(userOrganizations.userId,a.userId));
    await db.insert(userOrganizations).values({userId:a.userId,organizationId:other.organizationId,role:'owner'});
    importInvoices.mockClear();await recover();expect(importInvoices).not.toHaveBeenCalled();
    expect(await payload(id)).toMatchObject({state:'stale'});
  });
  test.each([[op,args],['quickbooks.inspect_import',importArgs]] as const)('abandoned %s is terminal and never redelivered',async(name,input)=>{
    const a=await actor(),id=await staged(a,name,input),p=await payload(id) as object;
    await db.update(jobs).set({payloadJson:{...p,state:'claimed',claimedAt:1}}).where(eq(jobs.id,id));
    lookup.mockClear();await recover();await recover();expect(lookup).not.toHaveBeenCalled();
    expect(await registry.read('quickbooks.submission_result',a,{id})).toEqual({jobId:id,state:'abandoned',result:undefined});
  });
}
