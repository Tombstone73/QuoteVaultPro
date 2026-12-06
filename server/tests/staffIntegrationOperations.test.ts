import express from 'express';
import request from 'supertest';
import { expect, jest, test } from '@jest/globals';
import { staffOperationsFor } from '../operations';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';

const privateValue = 'not-for-staff-intent';
process.env.QB_TOKEN_ENCRYPTION_KEY='offline-unit-receipt-fixture';
const enqueue = jest.fn(async (..._args: unknown[]) => undefined);
const update = jest.fn(async (..._args: unknown[]) => ({ epsLiveApiKey: privateValue }));
const manager = { organizationId: 'tenant-a', userId: 'staff-a', organizationRole: 'admin', permissions: [] };
const employee = { ...manager, organizationRole: 'employee' };
let role='admin', developer=false, syncPolicy='queue_only';
const row={where:()=>row,innerJoin:()=>row,orderBy:()=>[{id:'local'}],limit:()=>[{settings:{preferences:{quickBooks:{syncPolicy}}},role,developer}],
  *[Symbol.iterator]() { yield {orgRole:role,accountType:'INTERNAL_USER'}; }};
let stagedPayload:unknown;
const inserted=jest.fn((v:{payloadJson:unknown})=>{stagedPayload=v.payloadJson;return {returning:async()=>[{id:'submission'}]};});
const set=jest.fn((_value:unknown)=>({where:()=>({returning:async()=>[{payload:stagedPayload}]})}));
const store = { select: () => ({ from: () => row }),insert:()=>({values:inserted}),update:()=>({set}) };
const customerLookup=jest.fn(async (..._args:unknown[])=>({raw:privateValue}));
const previewCustomers=jest.fn(async (_org:string)=>[{qbCustomerId:'qb-1',contactNeedsReview:true}]);
const suspiciousContacts=jest.fn(async (_org:string)=>Array.from({length:103},(_,i)=>({contactId:`contact-${i}`,email:privateValue})));
const queueRows=jest.fn(async (..._args:unknown[])=>({page:1,pageSize:25,totalCount:1,totalPages:1,items:[{id:'local',resourceType:'invoice',queueState:'queued',eligibility:'syncable',lastError:privateValue,paymentReference:privateValue}]}));
const localQueue=jest.fn(async (..._args:unknown[])=>({requested:1,queued:1,skipped:0,rejected:0,results:[privateValue]}));
jest.unstable_mockModule('../db', () => ({ hasQuoteAttachmentPagesTable: () => false, db: { ...store, transaction: (fn:(tx:typeof store)=>unknown) => fn(store) } }));
jest.unstable_mockModule('../tenantContext', () => ({ getRequestOrganizationId: (req: { organizationId: string }) => req.organizationId }));
jest.unstable_mockModule('../middleware/requireDeveloperAccess', () => ({ requireDeveloperAccess: jest.fn() }));
jest.unstable_mockModule('../quickbooksService', () => ({
  getQuickBooksCustomerMigrationSourceStatus: async () => ({ state: 'connected', connected: true, lastOAuthErrorDescription: privateValue }),
  getActiveConnection: async () => ({ id: 'connection-a', companyId: privateValue, refreshToken: privateValue }),
  queueSyncJobsForOrganization: enqueue,
  fetchQBCustomerForInspection:customerLookup,
  fetchQBCustomersForPreview:previewCustomers,
  findSuspiciousQBContacts:suspiciousContacts,
}));
jest.unstable_mockModule('../workers/syncProcessor', () => ({}));
jest.unstable_mockModule('../services/quickbooksSyncQueueWorker', () => ({getQuickBooksSyncStabilityWindowMs:jest.fn(),enqueueSelectedQuickBooksSyncForOrg:localQueue,getQuickBooksSyncQueueCountsForOrg:jest.fn(),listQuickBooksSyncQueueItemsForOrg:queueRows,runSelectedQuickBooksSyncForOrg:jest.fn(),runQuickBooksSyncWorkerForOrg:jest.fn()}));
jest.unstable_mockModule('../services/payments/paymentProvider.service', () => ({
  getLocalPaymentConfiguration: async () => ({ revision: 'r1', configuredProvider: 'none' }),
  updatePaymentSettings: update, createHostedSession: jest.fn(), prepareEpsCheckout: jest.fn(), preparePaymentSettings: jest.fn(), recordHostedResult: jest.fn(), getPaymentSettings: jest.fn(), PaymentProviderError: Error,
}));

async function registry(app=express()) {
  const next = (req:any,_res:any,next:()=>void)=>{req.organizationId='tenant-a';next();};
  const middleware = { isAuthenticated: next, tenantContext: next, isAdminOrOwner: next };
  (await import('../routes/quickbooks.routes')).registerQuickBooksRoutes(app, middleware);
  (await import('../routes/paymentProvider.routes')).registerPaymentProviderRoutes(app, middleware);
  return staffOperationsFor(app);
}

test('discovery excludes OAuth, hosted handoffs and internal worker; QuickBooks status never returns diagnostics', async () => {
  const ops = await registry();
  expect((await ops.discover(employee)).map(o => o.id).filter(id=>id.startsWith('quickbooks.'))).toEqual(['quickbooks.invoice_queue','quickbooks.invoice_retry','quickbooks.invoice_sync','quickbooks.payment_sync','quickbooks.submission_result']);
  const ids=(await ops.discover(manager)).map(o => o.id);
  expect(ids).toEqual(expect.arrayContaining(['quickbooks.queue_pull','quickbooks.queue_push','quickbooks.status','quickbooks.import_invoices','quickbooks.enqueue_selected','quickbooks.trigger']));
  expect(ids.join(' ')).not.toMatch(/oauth|auth_url|callback|debug_/);
  expect((await ops.readWithReceipt('quickbooks.connect_handoff',manager,{})).data).toMatchObject({browserOnly:true,href:'/settings/integrations'});
  await expect(ops.read('quickbooks.connect_handoff',employee,{})).rejects.toThrow('unavailable');
  expect(JSON.stringify(await ops.read('quickbooks.status', manager, {}))).not.toContain(privateValue);
  await expect(ops.read('quickbooks.status', employee, {})).rejects.toThrow('unavailable');
});

test('all suspicious contacts on the browser report are reachable without returning private contact fields',async()=>{
  const app=express(),ops=await registry(app),id='quickbooks.suspicious_contacts';
  const response=await request(app).get('/api/integrations/quickbooks/repair/suspicious-contacts').expect(200);
  const first=await ops.read(id,manager,{}) as {contactIds:string[];nextOffset:number};
  const last=await ops.read(id,manager,{offset:first.nextOffset}) as {contactIds:string[];nextOffset:null};
  expect(first).toMatchObject({count:103,nextOffset:100});expect(last).toMatchObject({count:103,nextOffset:null});
  expect([...first.contactIds,...last.contactIds]).toEqual(response.body.data.map((r:{contactId:string})=>r.contactId));
  expect(JSON.stringify([first,last])).not.toContain(privateValue);
  await expect(ops.read(id,manager,{offset:-1})).rejects.toMatchObject({status:400});
  await expect(ops.read(id,employee,{})).rejects.toThrow('unavailable');
  expect(suspiciousContacts.mock.calls).toEqual([['tenant-a'],['tenant-a'],['tenant-a']]);
});

test('native queue and dispatch use the same tenant source; only safe queue fields reach dispatch',async()=>{
  const app=express(),ops=await registry(app);
  const response=await request(app).get('/api/integrations/quickbooks/queue/items?view=queued');
  const result=await ops.readWithReceipt('quickbooks.queue_items',manager,{view:'queued'});
  expect(response.body.data.items[0].id).toBe('local');
  expect(result.data).toMatchObject({items:[{id:'local',queueState:'queued'}]});
  expect(JSON.stringify(result)).not.toContain(privateValue);
  expect(queueRows.mock.calls.map(([i])=>(i as any).organizationId)).toEqual(['tenant-a','tenant-a']);
  const input={items:[{id:'local',resourceType:'invoice'}]};
  await ops.preview('quickbooks.enqueue_selected',manager,input);
  expect(localQueue).not.toHaveBeenCalled();
  expect(await ops.execute('quickbooks.enqueue_selected',manager,input,store as any)).toEqual({requested:1,queued:1,skipped:0,rejected:0});
  expect(localQueue).toHaveBeenCalledWith({organizationId:'tenant-a',...input},store);
});

test('developer lookups recheck privilege after commit and never persist raw provider results',async()=>{
  const ops=await registry(),id='quickbooks.debug_customer',input={customerId:'123'};
  await expect(ops.preview(id,manager,input)).rejects.toThrow('unavailable');
  try {
    developer=true;
    expect(JSON.stringify(await ops.preview(id,employee,input))).not.toContain(privateValue);
    expect(inserted).not.toHaveBeenCalled();
    await expect(withOperationalEventScope(async()=>{
      await ops.execute(id,employee,input,store as any);
      throw new Error('Commit aborted');
    })).rejects.toThrow('Commit aborted');
    expect(inserted).toHaveBeenCalledWith(expect.objectContaining({organizationId:'tenant-a',status:'processing'}));
    expect(customerLookup).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    await withOperationalEventScope(async()=>{await ops.execute(id,employee,input,store as any);developer=false;});
    expect(customerLookup).not.toHaveBeenCalled();
    developer=true;await withOperationalEventScope(()=>ops.execute(id,employee,input,store as any));
    expect(customerLookup).toHaveBeenCalledWith('tenant-a','123');
    expect(set).toHaveBeenCalledWith(expect.objectContaining({status:'synced'}));
    role='employee';await expect(ops.preview('quickbooks.enqueue_selected',manager,{items:[{id:'local',resourceType:'invoice'}]})).rejects.toThrow('unavailable');
  }finally{developer=false;role='admin';}
});

test('review only proposes jobs; default push policy blocks even the writer; enqueue receives the canonical transaction', async () => {
  const ops = await registry();
  const input = { resources: ['customers', 'invoices'] };
  await expect(ops.preview('quickbooks.queue_push', manager, input)).rejects.toThrow('queue_only');
  await expect(ops.execute('quickbooks.queue_push', manager, input, store as any)).rejects.toThrow('queue_only');
  const preview = await ops.preview('quickbooks.queue_pull', manager, input);
  expect(JSON.stringify(preview)).not.toContain(privateValue);
  expect(enqueue).not.toHaveBeenCalled();
  await ops.execute('quickbooks.queue_pull', manager, input, store as any);
  expect(enqueue).toHaveBeenCalledWith('tenant-a', 'pull', input.resources, store);
});

test('payment settings prohibit credentials and URL input; preserve hosted-only mode and suppress private writer response', async () => {
  const ops = await registry();
  const id = 'payments.update_provider_configuration';
  for (const extra of [{ epsLiveApiKey: privateValue }, { epsLiveBaseUrl: privateValue }, { organizationId: 'another' }]) {
    await expect(ops.preview(id, manager, { epsEnabled: true, ...extra })).rejects.toThrow('contract');
  }
  await expect(ops.preview(id, employee, { epsEnabled: true })).rejects.toThrow('unavailable');
  await ops.preview(id, manager, { epsEnabled: true });
  expect(update).not.toHaveBeenCalled();
  expect(await ops.execute(id, manager, { epsEnabled: true }, store as any)).toBeUndefined();
  expect(update).toHaveBeenCalledWith('tenant-a', { epsEnabled: true, epsSupportedModes: ['hosted_cnp'] }, store);
});

test('browser queue writes honor the shared transaction, validation and current admin membership', async () => {
  const app = express();
  app.use(express.json(), (req:any,_res,next) => { req.user={id:'staff-a'}; req.orgRole='admin'; next(); });
  await registry(app);
  const post = (direction:string, body:unknown) => request(app).post(`/api/integrations/quickbooks/sync/${direction}`).send(body as object);
  const input = {resources:['customers']};
  enqueue.mockClear();
  await post('pull', input).expect(200);
  expect(enqueue).toHaveBeenCalledWith('tenant-a','pull',input.resources,store);
  await post('pull', {...input,organizationId:'another'}).expect(400);
  await post('push', input).expect(409);
  try { role='employee'; await post('pull', input).expect(404); } finally { role='admin'; }
  expect(enqueue).toHaveBeenCalledTimes(1);
  try {
    syncPolicy='immediate';
    await post('push', input).expect(200);
    expect(enqueue).toHaveBeenLastCalledWith('tenant-a','push',input.resources,store);
    expect(enqueue).toHaveBeenCalledTimes(2);
  } finally { syncPolicy='queue_only'; }
});

test('aborted customer preview and native request without a staff actor never fetch provider details', async () => {
  const app=express(), ops=await registry(app);
  await expect(withOperationalEventScope(async()=>{
    const result=await ops.execute('quickbooks.preview_customers',manager,{},store as any);
    expect(result).toMatchObject({status:'staged'});
    throw new Error('abort preview submission');
  })).rejects.toThrow('abort preview submission');
  expect(previewCustomers).not.toHaveBeenCalled();
  await request(app).get('/api/integrations/quickbooks/import-preview/customers').expect(403);
  expect(previewCustomers).not.toHaveBeenCalled();
});
