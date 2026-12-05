import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { db, pool } from '../db';
import { organizations, users, userOrganizations, customers, invoices, payments, auditLogs } from '@shared/schema';
import { staffOperationsFor } from '../operations';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';

const syncInvoice=jest.fn(async(..._args:unknown[])=>({qbInvoiceId:'qb-inv',invoiceVersion:1}));
const syncPayment=jest.fn(async(..._args:unknown[])=>({qbPaymentId:'qb-payment'}));
const disconnect=jest.fn(async(..._args:unknown[])=>{});
const secret='browser-state-never-dispatched';
const start=jest.fn(async(..._args:unknown[])=>`https://example.invalid/connect?state=${secret}`);
jest.unstable_mockModule('../quickbooksService',()=>({getActiveConnection:async()=>({id:'connection',companyId:'realm',refreshToken:secret}),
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
  await db.insert(organizations).values({id:org,name:'QB records fixture',slug:org});await db.insert(users).values({id:user,accountType:'INTERNAL_USER'});
  await db.insert(userOrganizations).values({organizationId:org,userId:user,role:'member',isActive:true});
  await db.insert(customers).values({id:customer,organizationId:org,companyName:'Fixture'});
  const mw={isAuthenticated:auth,tenantContext:next,isAdminOrOwner:(req:any,res:any,n:()=>void)=>req.orgRole==='admin'?n():res.sendStatus(403)};
  (await import('../routes/quickbooks.routes')).registerQuickBooksRoutes(app,mw);
  (await import('../routes/quickbooksRecord.routes')).registerQuickBooksRecordRoutes(app,mw);
});
afterAll(async()=>{await pool.end();});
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
