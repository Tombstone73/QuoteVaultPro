import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { db, pool } from '../db';
import { organizations, users, userOrganizations, customers, invoices, payments, auditLogs, accountingSyncJobs } from '@shared/schema';
import { staffOperationsFor } from '../operations';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';

const syncInvoice=jest.fn(async(..._args:unknown[])=>({qbInvoiceId:'qb-inv',invoiceVersion:1}));
const syncPayment=jest.fn(async(..._args:unknown[])=>({qbPaymentId:'qb-payment'}));
const disconnect=jest.fn(async(..._args:unknown[])=>{});
const secret='browser-state-never-dispatched';
const privateField='private customer memo';
const preview=jest.fn(async(..._args:unknown[])=>({rows:[{qbInvoiceId:'7',classification:'historical',canImport:true,referenceDebug:privateField}],pageSize:25}));
const imported=jest.fn(async(...args:unknown[])=>{const r={created:1,updated:0,skipped:0,excluded:0,failed:0,importedOpenAr:0,importedHistorical:1,stagedForReview:0,numberingConflicts:0,errors:[privateField]};await db.transaction(tx=>(args[6] as Function)(tx,r));return r;});
const digest='a'.repeat(64);
const customersPreview=jest.fn(async(..._args:unknown[])=>[{contactNeedsReview:true,email:privateField}]);
const invoiceLookup=jest.fn(async(_org:string,id:string)=>id==='missing'?null:{raw:{memo:privateField},transformed:{invoiceNumber:id}});
const customerLookup=jest.fn(async(..._args:unknown[])=>({inspection:{name:'customer'},raw:{notes:privateField}}));
const search=jest.fn(async(..._args:unknown[])=>[{qbCustomerId:'9',name:privateField}]);
const start=jest.fn(async(..._args:unknown[])=>`https://example.invalid/connect?state=${secret}`);
jest.unstable_mockModule('../quickbooksService',()=>({getActiveConnection:async()=>({id:'connection',companyId:'realm',refreshToken:secret}),
  fetchQBInvoicePreviewPage:preview,inspectQBImport:async()=>({digest,rows:[]}),importQBInvoicesByIds:imported,fetchQBCustomersForPreview:customersPreview,fetchQBInvoiceByNumber:invoiceLookup,fetchQBCustomerForInspection:customerLookup,searchQBCustomersForInspection:search,
  syncSingleInvoiceToQuickBooksForOrganization:syncInvoice,syncSinglePaymentToQuickBooksForOrganization:syncPayment,disconnectConnectionForOrganization:disconnect,getAuthorizationUrlForOrganization:start}));
jest.unstable_mockModule('../invoicesService',()=>({getInvoiceWithRelations:async(id:string,org:string)=>({id,organizationId:org})}));
jest.unstable_mockModule('../tenantContext',()=>({getRequestOrganizationId:(req:{organizationId:string})=>req.organizationId}));
jest.unstable_mockModule('../services/quickbooksSyncQueueWorker',()=>Object.fromEntries(['getQuickBooksSyncStabilityWindowMs','enqueueSelectedQuickBooksSyncForOrg','getQuickBooksSyncQueueCountsForOrg','listQuickBooksSyncQueueItemsForOrg','runSelectedQuickBooksSyncForOrg','runQuickBooksSyncWorkerForOrg'].map(k=>[k,jest.fn()])));
jest.unstable_mockModule('../workers/syncProcessor',()=>({}));
const app=express(),ops=staffOperationsFor(app),org=randomUUID(),user=randomUUID(),customer=randomUUID();
const a={organizationId:org,userId:user,organizationRole:'employee',permissions:[]};
const auth=(req:any,res:any,next:()=>void)=>{if(!req.headers['x-staff'])return res.sendStatus(401);req.user={id:user,accountType:'INTERNAL_USER'};req.orgRole=req.headers['x-staff'];req.organizationId=org;next();};
const next=(_req:any,_res:any,next:()=>void)=>next();
const headers={'x-staff':'employee'};
beforeAll(async()=>{
  process.env.QB_TOKEN_ENCRYPTION_KEY='offline-record-test';
  app.use(express.json());
  await db.insert(organizations).values({id:org,name:'QB records fixture',slug:org});await db.insert(users).values({id:user,accountType:'INTERNAL_USER'});
  await db.insert(userOrganizations).values({organizationId:org,userId:user,role:'member',isActive:true});
  await db.insert(customers).values({id:customer,organizationId:org,companyName:'Fixture'});
  const mw={isAuthenticated:auth,tenantContext:next,isAdminOrOwner:(req:any,res:any,n:()=>void)=>req.orgRole==='admin'?n():res.sendStatus(403)};
  (await import('../routes/quickbooks.routes')).registerQuickBooksRoutes(app,mw);
  (await import('../routes/quickbooksRecord.routes')).registerQuickBooksRecordRoutes(app,mw);
});

test('six HTTP adapters and dispatch claim identical provider arguments; detailed browser responses do not enter receipts',async()=>{
  await db.update(userOrganizations).set({role:'admin',isActive:true}).where(eq(userOrganizations.userId,user));
  await db.update(users).set({isPlatformDeveloper:true}).where(eq(users.id,user));
  const admin={...a,organizationRole:'admin'},base='/api/integrations/quickbooks/';
  const selection={quickBooksInvoiceIds:['7','7','8'],mode:'historical',invoiceModes:{'8':'skip'}};
  const review=await request(app).post(base+'import/inspection').set('x-staff','admin').send(selection).expect(200);
  const cases=[
    ['preview_invoices','import-preview/invoices?pageSize=25&debugReferenceFields=1',{pageSize:25,debugReferenceFields:true},preview],
    ['preview_customers','import-preview/customers',{},customersPreview],
    ['debug_invoice','debug/invoice/INV?rawOnly=1',{invoiceNumber:'INV',rawOnly:true},invoiceLookup],
    ['debug_customer','debug/customer/9',{customerId:'9'},customerLookup],
    ['debug_customer_search','debug/customer-search?q=staff',{q:'staff'},search],
    ['import_invoices','import/invoices',{...selection,reviewJobId:review.body.jobId,reviewDigest:digest},imported],
  ] as const;
  for(const [name,path,input,adapter] of cases){
    adapter.mockClear();const op='quickbooks.'+name;
    await ops.preview(op,admin,input);expect(adapter).not.toHaveBeenCalled();
    const response=await (name==='import_invoices'?request(app).post(base+path).send(input):request(app).get(base+path)).set('x-staff','admin');
    expect(response.status).toBe(200);expect(JSON.stringify(response.body)).toContain(privateField);
    if(name==='debug_invoice')expect(response.body).toMatchObject({success:true,invoiceNumber:'INV',data:{memo:privateField}});
    const ticket=await withOperationalEventScope(()=>db.transaction(tx=>ops.execute(op,admin,input,tx))) as {jobId:string};
    const receipt=await ops.read('quickbooks.submission_result',admin,{id:ticket.jobId});
    expect(receipt).toMatchObject({state:'completed'});expect(JSON.stringify(receipt)).not.toContain(privateField);
    await app.locals.recoverQuickBooksSubmissions();if(name==='import_invoices'){expect(adapter.mock.calls).toHaveLength(1);expect(adapter.mock.calls[0].slice(0,6)).toEqual([org,['7','8'],'historical',user,{'8':'skip'},digest]);}else{expect(adapter.mock.calls).toHaveLength(2);expect(adapter.mock.calls[0]).toEqual(adapter.mock.calls[1]);}
    const recovered=await request(app).get(base+`jobs/${ticket.jobId}/submission?view=browser`).set('x-staff','admin');expect(recovered.body.data).toEqual(response.body.data);
    const [saved]=await db.select().from(accountingSyncJobs).where(eq(accountingSyncJobs.id,ticket.jobId));expect(JSON.stringify(saved)).not.toContain(privateField);
  }
  const count=imported.mock.calls.length;
  let pendingId='';
  await expect(withOperationalEventScope(async()=>{
    const ticket=await db.transaction(tx=>ops.execute('quickbooks.preview_customers',admin,{},tx)) as {jobId:string};pendingId=ticket.jobId;throw Error('simulate lost callback');
  })).rejects.toThrow('simulate lost callback');
  const poll=()=>request(app).get(base+`jobs/${pendingId}/submission?view=browser`).set('x-staff','admin');
  expect((await poll()).status).toBe(202);customersPreview.mockClear();await app.locals.recoverQuickBooksSubmissions();
  expect((await poll()).body.data).toEqual([{contactNeedsReview:true,email:privateField}]);await poll();expect(customersPreview).toHaveBeenCalledTimes(1);
  const skip=await request(app).post(base+'import/invoices').set('x-staff','admin').send({mode:'suggested',invoices:[{qbId:'7',classification:'skip'}]});
  expect(skip.status).toBe(400);expect(imported).toHaveBeenCalledTimes(count);
  expect((await request(app).post(base+'import/invoices').set('x-staff','admin').send({quickBooksInvoiceIds:['1'],mode:'suggested'})).status).toBe(400);
  expect((await request(app).get(base+'debug/invoice/missing').set('x-staff','admin')).status).toBe(404);
  await db.update(users).set({isPlatformDeveloper:false}).where(eq(users.id,user));
  expect((await request(app).get(base+'debug/customer/9').set('x-staff','admin')).status).toBe(403);
  await expect(ops.preview('quickbooks.debug_customer',admin,{customerId:'9'})).rejects.toThrow('unavailable');
  await db.update(userOrganizations).set({isActive:false}).where(eq(userOrganizations.userId,user));
  expect((await request(app).get(base+'import-preview/customers').set('x-staff','admin')).status).not.toBe(200);
  await expect(ops.preview('quickbooks.preview_customers',admin,{})).rejects.toThrow('unavailable');
  await db.update(userOrganizations).set({role:'member',isActive:true}).where(eq(userOrganizations.userId,user));
});
afterAll(async()=>{await pool.end();});
test('reload before the confirm response resolves the exact owned job while a competing worker checks the claim',async()=>{
  const base='/api/integrations/quickbooks',selection={invoices:[{qbId:'reload',classification:'historical'}]};
  await db.update(userOrganizations).set({role:'admin'}).where(eq(userOrganizations.userId,user));
  const review=await request(app).post(`${base}/import/inspection`).set('x-staff','admin').send(selection).expect(200);
  const receipt=`${base}/jobs/${review.body.jobId}/submission?by=review&view=browser`;
  let signal!:()=>void,release!:()=>void;
  const entered=new Promise<void>(r=>signal=r),gate=new Promise<void>(r=>release=r);
  const normal=imported.getMockImplementation()!;
  imported.mockClear().mockImplementationOnce(async(...args)=>{signal();await gate;return normal(...args);});
  const submitted=request(app).post(`${base}/import/invoices`).set('x-staff','admin').send({...selection,reviewJobId:review.body.jobId,reviewDigest:digest}).then(r=>r);
  try {
    await entered;await app.locals.recoverQuickBooksSubmissions();
    const pending=await request(app).get(receipt).set('x-staff','admin').expect(202);
    expect(pending.body.data).toMatchObject({state:'claimed'});
    await request(app).get(receipt).expect(401);
    for(const actor of [{...a,userId:randomUUID()},{...a,organizationId:randomUUID()}]){
      await expect(ops.read('quickbooks.submission_result',{...actor,organizationRole:'admin'},{id:review.body.jobId,byReview:true})).rejects.toThrow();
    }
    release();await submitted;const final=await request(app).get(receipt).set('x-staff','admin').expect(200);
    expect(final.body).toMatchObject({state:'completed',jobId:pending.body.data.jobId,data:{created:1}});expect(imported).toHaveBeenCalledTimes(1);
  }finally{release();await submitted;await db.update(userOrganizations).set({role:'member'}).where(eq(userOrganizations.userId,user));}
});
async function invoice(approved=true){const [v]=await db.insert(invoices).values({organizationId:org,customerId:customer,createdByUserId:user,invoiceNumber:Math.floor(Math.random()*1e9),status:'billed',total:'10',invoiceVersion:1,accountingApprovedVersion:approved?1:null,accountingApprovedAt:approved?new Date():null}).returning();return v;}
async function go(op:string,id:string){const r=await withOperationalEventScope(()=>db.transaction(tx=>ops.execute(op,a,{id},tx))) as {jobId:string};return ops.read('quickbooks.submission_result',a,{id:r.jobId});}
test('member can queue and explicitly sync approved invoice; retry keeps native fail-soft response and audit',async()=>{
  const v=await invoice(),id=v.id;
  const resp=await request(app).post(`/api/invoices/${id}/qb/queue`).set(headers);expect(resp.status).toBe(200);
  expect((await db.select().from(invoices).where(eq(invoices.id,id)))[0].qbSyncStatus).toBe('pending');expect(syncInvoice).not.toHaveBeenCalled();
  await ops.preview('quickbooks.invoice_sync',a,{id});expect(syncInvoice).not.toHaveBeenCalled();
  expect(await go('quickbooks.invoice_sync',id)).toMatchObject({state:'completed',result:{outcome:'synced'}});
  expect(syncInvoice.mock.calls).toEqual([[org,id]]);
  const nativeSync=await request(app).post(`/api/invoices/${id}/qb/sync`).set(headers);expect(nativeSync.status).toBe(200);expect(nativeSync.body.data).toMatchObject({id,organizationId:org});
  syncInvoice.mockRejectedValueOnce(new Error(secret));expect((await request(app).post(`/api/invoices/${id}/retry-qb-sync`).set(headers)).status).toBe(200);
  expect((await db.select().from(invoices).where(eq(invoices.id,id)))[0]).toMatchObject({qbSyncStatus:'failed',qbLastError:'QuickBooks invoice sync failed'});
  const audits=await db.select().from(auditLogs).where(eq(auditLogs.entityId,id));expect(audits.map(r=>r.actionType)).toEqual(expect.arrayContaining(['invoice_qb_sync_queued','invoice_qb_sync_manual','invoice_qb_sync_failed']));expect(JSON.stringify(audits)).not.toContain(secret);
});
test('missing and unapproved records denied before provider; payment is succeeded-only and already linked payment is not resent',async()=>{
  const denied=await invoice(false),id=denied.id;
  for(const op of ['invoice_sync','invoice_retry','invoice_queue'])await expect(ops.preview('quickbooks.'+op,a,{id})).rejects.toThrow(/Approve invoice/);
  await expect(ops.preview('quickbooks.invoice_sync',{...a,organizationId:randomUUID()},{id})).rejects.toThrow('unavailable');
  const other=randomUUID();await db.insert(organizations).values({id:other,name:'Foreign QB fixture',slug:other});await db.insert(userOrganizations).values({organizationId:other,userId:user,role:'admin',isActive:true});
  await expect(ops.preview('quickbooks.invoice_sync',{...a,organizationId:other,organizationRole:'admin'},{id})).rejects.toThrow('Invoice not found');
  expect((await request(app).post(`/api/invoices/${randomUUID()}/qb/sync`).set(headers)).status).toBe(404);
  const v=await invoice();await db.update(invoices).set({qbInvoiceId:'qb-inv'}).where(eq(invoices.id,v.id));
  const [p]=await db.insert(payments).values({organizationId:org,invoiceId:v.id,amount:'10',method:'cash',provider:'manual',status:'captured'}).returning();
  await expect(ops.preview('quickbooks.payment_sync',a,{id:p.id})).rejects.toThrow('Only succeeded');
  await db.update(payments).set({status:'succeeded'}).where(eq(payments.id,p.id));
  expect((await request(app).post(`/api/payments/${p.id}/qb/sync`).set(headers)).body).toMatchObject({success:true,data:{qbPaymentId:'qb-payment'}});
  expect(await go('quickbooks.payment_sync',p.id)).toMatchObject({state:'completed',result:{outcome:'already_synced'}});expect(syncPayment.mock.calls).toEqual([[org,p.id]]);
});
test('browser-only authenticated OAuth generation; no handoff secret or disconnect authority for tenant members',async()=>{
  const base='/api/integrations/quickbooks',admin={...a,organizationRole:'admin'};
  expect((await request(app).get(base+'/auth-url')).status).toBe(401);
  expect((await request(app).get(base+'/auth-url').set(headers)).status).toBe(403);
  await expect(ops.preview('quickbooks.disconnect',admin,{})).rejects.toThrow('unavailable');
  expect(disconnect).not.toHaveBeenCalled();
  await db.update(userOrganizations).set({role:'admin'}).where(eq(userOrganizations.userId,user));
  const handoff=await ops.readWithReceipt('quickbooks.connect_handoff',admin,{});expect(handoff.data).toMatchObject({browserOnly:true});expect(JSON.stringify(handoff)).not.toContain(secret);expect(start).not.toHaveBeenCalled();
  expect((await request(app).get(base+'/auth-url').set('x-staff','admin')).body.authUrl).toContain(secret);expect(start).toHaveBeenCalledWith(org);
  await ops.preview('quickbooks.disconnect',admin,{});expect(disconnect).not.toHaveBeenCalled();
  expect((await request(app).post(base+'/disconnect').set('x-staff','admin')).body.success).toBe(true);expect(disconnect.mock.calls).toEqual([[org]]);
});
