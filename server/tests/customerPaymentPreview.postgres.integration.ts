import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db';
import { auditLogs, customerAccountCreditApplicationBatches, customerAccountCreditApplications, customerAccountCredits, customerContacts, customerPaymentBatches, customers, invoices, oauthConnections, orders, organizations, payments, userOrganizations, users } from '@shared/schema';
import { previewCustomerPayment, recordCustomerPayment } from '../services/billing/customerPaymentOperations';
import { addBusinessCalendarDays, organizationBusinessToday } from '../lib/orderDueDate';
jest.unstable_mockModule('sharp',()=>({default:()=>{throw new Error('No image processing in synthetic payment tests');}}));
jest.unstable_mockModule('../lib/stripe',()=>({getStripeClient:()=>{throw new Error('Unexpected gateway request');},getStripeWebhookSecret:()=>'',getStripeModeFromSecretKey:()=> 'unknown',assertStripeServerConfig:()=>({ok:false,mode:'unknown',webhookSecretStatus:'missing',reason:'missing_secret_key'}),createInvoicePaymentIntent:()=>{throw new Error('Unexpected gateway request');}}));
let org:string,actor:string,customer:string,app:express.Express;
beforeAll(async()=>{
 const key=randomUUID();org=(await db.insert(organizations).values({name:'Synthetic native preview regression',slug:'native-preview-'+key}).returning())[0].id;
 actor=(await db.insert(users).values({email:key+'@example.test',role:'admin'}).returning())[0].id;
 await db.insert(userOrganizations).values({organizationId:org,userId:actor,role:'admin'});
 customer=(await db.insert(customers).values({organizationId:org,companyName:'Synthetic native customer'}).returning())[0].id;
 app=express();app.use(express.json());
 const auth=(req:any,_res:any,next:any)=>{req.organizationId=org;req.orgRole='admin';req.actorOrgRole='admin';req.user={id:actor};next();};
 const {registerMvpInvoicingRoutes}=await import('../routes/mvpInvoicing.routes');await registerMvpInvoicingRoutes(app,{isAuthenticated:auth,tenantContext:auth});
},180000);
afterAll(async()=>{
 if (org) {
   await db.delete(payments).where(eq(payments.organizationId, org));
   await db.delete(customerAccountCreditApplications).where(eq(customerAccountCreditApplications.organizationId, org));
   await db.delete(customerAccountCreditApplicationBatches).where(eq(customerAccountCreditApplicationBatches.organizationId, org));
   await db.delete(customerAccountCredits).where(eq(customerAccountCredits.organizationId, org));
 }
 if(org){await db.delete(customerPaymentBatches).where(eq(customerPaymentBatches.organizationId,org));await db.delete(auditLogs).where(eq(auditLogs.organizationId,org));await db.delete(invoices).where(eq(invoices.organizationId,org));await db.delete(orders).where(eq(orders.organizationId,org));await db.delete(customerContacts).where(eq(customerContacts.organizationId,org));await db.delete(customers).where(eq(customers.organizationId,org));await db.delete(organizations).where(eq(organizations.id,org));}if(actor)await db.delete(users).where(eq(users.id,actor));
});
async function nativeInvoice(){
 const order=(await db.insert(orders).values({organizationId:org,customerId:customer,orderNumber:'SYNTH-'+randomUUID(),createdByUserId:actor,state:'production_complete',status:'completed'}).returning())[0];
 const invoice=(await db.insert(invoices).values({organizationId:org,customerId:customer,orderId:order.id,invoiceNumber:Math.floor(Math.random()*1e9),createdByUserId:actor,status:'billed',subtotal:'100',tax:'0',total:'100',subtotalCents:10000,totalCents:10000,taxCents:0,amountPaid:'0',balanceDue:'100'}).returning())[0];
 return {order,invoice};
}
test('two native invoices with legitimate same-tenant Orders and null Redo provenance preview correctly',async()=>{
 const a=await nativeInvoice(),b=await nativeInvoice();expect(a.order.redoRootOrderId).toBeNull();
 const preview=await previewCustomerPayment({organizationId:org,invoiceIds:[a.invoice.id,b.invoice.id],amountCents:15000,allocationMode:'oldest_first',staffSelection:true});
 expect(preview).toMatchObject({selectedCount:2,eligibleCount:2,totalOutstandingCents:20000,appliedAmountCents:15000,customerId:customer});expect(preview.allocations.reduce((sum,a)=>sum+a.amountCents,0)).toBe(15000);
});

const previewInput=(ids:string[])=>({organizationId:org,invoiceIds:ids,amountCents:15000,allocationMode:'oldest_first' as const,staffSelection:true});
const recordInput=(ids:string[],extra:Record<string,unknown>={})=>({...previewInput(ids),actorUserId:actor,expectedCustomerId:customer,method:'check',appliedAt:new Date(),idempotencyKey:randomUUID(),...extra});
async function financialRows(){return {invoices:await db.select().from(invoices).where(eq(invoices.organizationId,org)),payments:await db.select().from(payments).where(eq(payments.organizationId,org)),batches:await db.select().from(customerPaymentBatches).where(eq(customerPaymentBatches.organizationId,org)),audits:await db.select().from(auditLogs).where(eq(auditLogs.organizationId,org))};}

test('one $400 receipt exports ten independent payments and preserves historical QuickBooks evidence', async () => {
  const { retiredGroupedPaymentErrors } = await import('../services/quickBooksPaymentEligibility');
  const queue = await import('../services/quickbooksSyncQueueWorker');
  const qb = await import('../quickbooksService');
  const { quickBooksCredentialManager } = await import('../services/quickbooksCredentialManager');
  const realm = 'synthetic-native-realm';
  const [connection] = await db.insert(oauthConnections).values({ organizationId: org, provider: 'quickbooks', companyId: realm,
    accessToken: 'synthetic-token', refreshToken: 'synthetic-refresh', expiresAt: new Date(Date.now() + 3600000) }).returning();
  await db.update(customers).set({ externalAccountingId: 'qb-native-buyer' }).where(eq(customers.id, customer));
  const invoiceSources = new Map<string, any>();
  const createReceipt = async (prefix: string, count: number) => {
    const rows = await Promise.all(Array.from({ length: count }, () => nativeInvoice()));
    for (const [index, { invoice }] of Array.from(rows.entries())) {
      const id = `${prefix}-${index}`;
      await db.update(invoices).set({ qbInvoiceId: id, accountingApprovedAt: new Date(), accountingApprovedVersion: 1 }).where(eq(invoices.id, invoice.id));
      invoiceSources.set(id, { Id: id, Balance: 100, CustomerRef: { value: 'qb-native-buyer' } });
    }
    const result = await recordCustomerPayment(recordInput(rows.map(r => r.invoice.id), { allocationMode: 'custom',
      method: 'check', reference: 'SYNTH-400', amountCents: count * 4000,
      customAllocations: rows.map(({ invoice }) => ({ invoiceId: invoice.id, amountCents: 4000 })) }));
    const ids = rows.map(({ invoice }) => result.payments.find(p => p.invoiceId === invoice.id)!.id);
    return { result, rows, ids, items: ids.map(id => ({ id, resourceType: 'payment' as const })) };
  };
  const env = { QUICKBOOKS_CLIENT_ID: 'synthetic-client', QUICKBOOKS_CLIENT_SECRET: 'synthetic-secret',
    QUICKBOOKS_REDIRECT_URI: 'https://example.test/callback', QUICKBOOKS_ENVIRONMENT: 'sandbox' };
  const savedEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const token = jest.spyOn(quickBooksCredentialManager, 'getValidAccessToken').mockResolvedValue('synthetic-token');
  const success = jest.spyOn(quickBooksCredentialManager, 'recordSuccessfulRequest').mockResolvedValue(undefined);
  const originalFetch = global.fetch;
  const posted: Array<{ payload: Record<string, any>; requestId: string | null }> = [];
  const historical: Record<string, any>[] = [];
  let loseResponse = false;
  let hideReceipt = false;
  let unavailableInvoice = '';
  global.fetch = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://sandbox-quickbooks.api.intuit.com');
    const path = url.pathname.replace(`/v3/company/${realm}`, '');
    const query = url.searchParams.get('query') ?? '';
    const evidence = [...posted.map(row => row.payload), ...historical];
    if (path === '/query') return Response.json({ QueryResponse: { Payment: hideReceipt ? [] : evidence.filter(row => query.includes(`'${row.PaymentRefNum}'`)) } });
    if (path.startsWith('/invoice/')) {
      const id = path.split('/').at(-1)!;
      if (id === unavailableInvoice) throw new Error('Temporary invoice read failure');
      return Response.json({ Invoice: invoiceSources.get(id) });
    }
    if (path.startsWith('/payment/')) return Response.json({ Payment: evidence.find(row => row.Id === path.split('/').at(-1)) });
    if (path === '/payment' && init?.method === 'POST') {
      const payload = { ...JSON.parse(String(init.body)), Id: `native-payment-${posted.length + 1}`, UnappliedAmt: 0 };
      posted.push({ payload, requestId: url.searchParams.get('requestid') });
      if (loseResponse) throw new Error('Synthetic lost response');
      return Response.json({ Payment: payload });
    }
    throw new Error(`Unexpected fake QuickBooks request ${path}`);
  }) as typeof fetch;
  const force = (items: Array<{ id: string; resourceType: 'payment' }>) => queue.runSelectedQuickBooksSyncForOrg({
    organizationId: org, items, syncMode: 'manual_force', actor: { userId: actor, userName: null },
  });
  try {
    const receipt = await createReceipt('ten', 10);
    expect(receipt.result.batch).toMatchObject({ amountCents: 40000, reference: 'SYNTH-400', method: 'check', customerId: customer });
    expect(receipt.result.payments.map(p => [p.customerPaymentBatchId, p.amountCents]))
      .toEqual(Array.from({ length: 10 }, () => [receipt.result.batch.id, 4000]));
    const [updated] = await db.select().from(invoices).where(eq(invoices.id, receipt.rows[0].invoice.id));
    expect(Number(updated.balanceDue)).toBe(60);
    await db.update(invoices).set({ accountingApprovedAt: null, accountingApprovedVersion: null, qbSyncStatus: 'synced',
      lastQbSyncedVersion: 1 }).where(eq(invoices.id, receipt.rows[0].invoice.id));
    await db.update(invoices).set({ qbInvoiceId: null }).where(eq(invoices.id, receipt.rows[9].invoice.id));
    const local = await queue.listQuickBooksSyncQueueItemsForOrg({ organizationId: org, view: 'all', page: 1, pageSize: 100 });
    expect(local.items.filter(x => receipt.ids.includes(x.id) && x.eligible)).toHaveLength(9);
    expect(await force(receipt.items)).toMatchObject({ synced: 9, skipped: 1 });
    expect(await force(receipt.items)).toMatchObject({ synced: 0, skipped: 10 });
    expect(posted).toHaveLength(9);
    await db.update(invoices).set({ qbInvoiceId: 'ten-9', accountingApprovedAt: null }).where(eq(invoices.id, receipt.rows[9].invoice.id));
    expect(await force([receipt.items[9]])).toMatchObject({ synced: 0, skipped: 1 });
    await db.update(invoices).set({ accountingApprovedAt: new Date() }).where(eq(invoices.id, receipt.rows[9].invoice.id));
    unavailableInvoice = 'ten-9';
    expect(await force([receipt.items[9]])).toMatchObject({ failed: 1 });
    unavailableInvoice = '';
    historical.push({ Id: 'unknown-prior-payment', PaymentRefNum: 'previous-ref', TotalAmt: 40,
      Line: [{ Amount: 40, LinkedTxn: [{ TxnType: 'Invoice', TxnId: 'ten-9' }] }] });
    invoiceSources.get('ten-9').LinkedTxn = [{ TxnType: 'Payment', TxnId: 'unknown-prior-payment' }];
    expect(await force([receipt.items[9]])).toMatchObject({ failed: 1, results: [expect.objectContaining({
      reason: expect.stringContaining('may already cover this allocation'),
    })] });
    expect(posted).toHaveLength(9);
    historical.pop();
    delete invoiceSources.get('ten-9').LinkedTxn;
    loseResponse = true;
    const race = await Promise.allSettled(Array.from({ length: 2 }, () => qb.syncSinglePaymentToQuickBooksForOrganization(org, receipt.ids[9])));
    expect(race.every(entry => entry.status === 'rejected')).toBe(true);
    expect(posted).toHaveLength(10);
    hideReceipt = true;
    expect(await force([receipt.items[9]])).toMatchObject({ failed: 1 });
    hideReceipt = false;
    loseResponse = false;
    expect(await force(receipt.items)).toMatchObject({ synced: 1, skipped: 9 });
    expect(posted.map(p => p.payload.Line[0].LinkedTxn[0].TxnId).sort()).toEqual(Array.from({ length: 10 }, (_, index) => `ten-${index}`));
    expect(posted.every(p => p.payload.Line.length === 1)).toBe(true);
    expect(posted.reduce((sum, p) => sum + p.payload.TotalAmt, 0)).toBe(400);
    expect(new Set(posted.map(p => p.requestId)).size).toBe(10);
    expect(new Set(posted.map(p => p.payload.PaymentRefNum)).size).toBe(10);
    const saved = (await financialRows()).payments.filter(p => receipt.ids.includes(p.id));
    expect(saved.every(p => p.syncStatus === 'synced')).toBe(true);
    expect(new Set(saved.map(p => p.externalAccountingId)).size).toBe(10);

    const legacy = await createReceipt('legacy', 2);
    await db.update(payments).set({ syncStatus: 'failed', syncError: retiredGroupedPaymentErrors[0], metadata: {} })
      .where(eq(payments.customerPaymentBatchId, legacy.result.batch.id));
    const legacyQueue = await queue.listQuickBooksSyncQueueItemsForOrg({ organizationId: org, view: 'failed', page: 1, pageSize: 100 });
    expect(legacyQueue.items.filter(x => legacy.ids.includes(x.id))).toEqual(expect.arrayContaining(legacy.ids.map(() =>
      expect.objectContaining({ lastError: null, canManualForce: true, canTransmit: false, receiptId: legacy.result.batch.id }))));
    await queue.runQuickBooksSyncWorkerForOrg({ organizationId: org, includeFailed: true, limitPerRun: 20, stabilityWindowMs: 0 });
    expect(posted).toHaveLength(10);
    const identity = `PrintersHero receipt ${legacy.result.batch.id}`;
    const ref = `PH-${createHash('sha256').update(`${org}:${identity}`).digest('hex').slice(0, 17)}`;
    historical.push({ Id: 'existing-group', PaymentRefNum: ref, PrivateNote: identity,
      CustomerRef: { value: 'qb-native-buyer' }, TxnDate: legacy.result.batch.appliedAt.toISOString().slice(0, 10), TotalAmt: 80,
      Line: ['legacy-0','legacy-1'].map(id => ({ Amount: 40, LinkedTxn: [{ TxnType: 'Invoice', TxnId: id }] })) });
    await db.update(payments).set({ externalAccountingId: 'existing-group', syncStatus: 'synced' }).where(eq(payments.id, legacy.ids[0]));
    await db.update(payments).set({ metadata: { quickBooksTenderSubmission: { companyId: realm } } }).where(eq(payments.id, legacy.ids[1]));
    expect(await force(legacy.items)).toMatchObject({ synced: 1, skipped: 1 });
    expect(posted).toHaveLength(10);
    expect((await financialRows()).payments.filter(p => legacy.ids.includes(p.id)).map(p => p.externalAccountingId))
      .toEqual(['existing-group', 'existing-group']);
    await db.update(payments).set({ externalAccountingId: null }).where(eq(payments.id, legacy.ids[1]));
    const unverified = await queue.listQuickBooksSyncQueueItemsForOrg({ organizationId: org, view: 'failed', page: 1, pageSize: 100 });
    expect(unverified.items.find(item => item.id === legacy.ids[1])).toMatchObject({
      eligible: false, canManualForce: false, ineligibleReason: expect.stringContaining('without a QuickBooks ID'),
    });
    expect(await force([legacy.items[1]])).toMatchObject({ skipped: 1, results: [expect.objectContaining({
      reason: expect.stringContaining('without a QuickBooks ID'),
    })] });
    await db.update(customerPaymentBatches).set({ provider: 'stripe' }).where(eq(customerPaymentBatches.id, legacy.result.batch.id));
    await db.update(payments).set({ syncStatus: 'pending', externalAccountingId: null }).where(eq(payments.id, legacy.ids[1]));
    expect(await force([legacy.items[1]])).toMatchObject({ skipped: 1 });
    expect(posted).toHaveLength(10);
  } finally {
    global.fetch = originalFetch;
    token.mockRestore(); success.mockRestore();
    for (const [key, value] of Object.entries(savedEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await db.update(customers).set({ externalAccountingId: null }).where(eq(customers.id, customer));
    await db.delete(oauthConnections).where(eq(oauthConnections.id, connection.id));
  }
}, 120_000);
test('customer receivables reconcile with the header, filter before paging and snapshot only payable matching invoices', async () => {
  const [buyer] = await db.insert(customers).values({ organizationId: org, companyName: 'Synthetic receivables buyer' }).returning();
  const today = organizationBusinessToday(new Date(), 'UTC');
  const due = (days: number) => new Date(`${addBusinessCalendarDays(today, days)}T12:00:00.000Z`);
  let invoiceNumber = 1_500_000_000;
  const issue = async (offset: number | null, patch: Partial<typeof invoices.$inferInsert> = {}) => {
    const [row] = await db.insert(invoices).values({
      organizationId: org, customerId: buyer.id, invoiceNumber: invoiceNumber++, status: 'billed', createdByUserId: actor,
      subtotal: '100', total: '100', tax: '0', subtotalCents: 10000, totalCents: 10000, taxCents: 0,
      amountPaid: '0', balanceDue: '100', dueDate: offset === null ? null : due(offset),
      accountingApprovedAt: due(-30), accountingApprovedVersion: 1, ...patch,
    }).returning();
    return row;
  };
  const settle = (invoiceId: string, amountCents: number, provider = 'manual') => db.insert(payments).values({
    organizationId: org, invoiceId, amountCents, amount: (amountCents / 100).toFixed(2), status: 'succeeded', provider, method: 'other',
  });
  const yesterday = await issue(-1);
  const partial = await issue(-2);
  await settle(partial.id, 3000);
  const credit = await issue(0);
  await settle(credit.id, 2000, 'customer_credit');
  const tomorrow = await issue(1);
  const undated = await issue(null);
  const fullyPaid = await issue(-3);
  await settle(fullyPaid.id, 10000);
  const draft = await issue(-4, { status: 'draft', accountingApprovedAt: null, accountingApprovedVersion: null });
  const voided = await issue(-5, { status: 'void' });
  const imported = await issue(-6, {
    importSource: 'quickbooks', isHistorical: false, qbInvoiceId: 'synthetic-import', historicalArState: 'historical_open_ar_reconciled',
    historicalArSourceBalanceCents: 4000, historicalArApprovedAt: due(-10), historicalArApprovedByUserId: actor,
    historicalArApprovalEvidence: { customerId: buyer.id, sourceInvoiceId: 'synthetic-import', sourceStatus: 'open', sourceDate: today,
      paymentEvidence: 'quickbooks_invoice_balance', originalCents: 10000, remainingCents: 4000, settledInSourceCents: 6000 },
  });
  const { getCustomerCreditExposure } = await import('../services/customerCreditExposureService');
  const header = () => getCustomerCreditExposure(org, buyer, db, { businessDate: today, timezone: 'UTC' });
  const list = (filter: string, extra = {}) => request(app).get('/api/invoices').query({
    customerId: buyer.id, customerInvoiceFilter: filter, sortBy: 'dueDate', sortDir: 'asc',
    includePaidHistorical: '1', includeCanceled: '1', ...extra,
  });
  const ids = (response: { body: { data: Array<{ id: string }> } }) => response.body.data.map(row => row.id);
  const initial = await header();
  expect(initial).toMatchObject({ outstandingArCents: 49000, overdueArCents: 21000, pendingBillingCents: 10000 });
  const first = await list('outstanding_ar', { pageSize: 2 });
  expect(first.status).toBe(200);
  expect(first.body.pagination).toMatchObject({ totalCount: 6, totalPages: 3 });
  expect(first.body.customerReceivableTotals).toEqual([{ currency: 'USD', remainingCents: initial.outstandingArCents, payableCount: 6, blockedCount: 0, blockedCents: 0 }]);
  expect(ids(first)).toEqual([imported.id, partial.id]);
  expect(first.body.data[1].customerReceivable).toMatchObject({ daysOverdue: 2, remainingCents: 7000 });
  expect(ids(await list('outstanding_ar', { page: 3, pageSize: 2 }))).toEqual([tomorrow.id, undated.id]);
  const overdue = await list('overdue');
  expect(overdue.body.customerReceivableTotals[0].remainingCents).toBe(initial.overdueArCents);
  expect(ids(overdue)).toEqual([imported.id, partial.id, yesterday.id]);
  expect(ids(await list('due_today'))).toEqual([credit.id]);
  expect(ids(await list('due_within_7_days'))).toEqual([credit.id, tomorrow.id]);
  expect(ids(await list('current'))).toEqual([credit.id, tomorrow.id]);
  expect(ids(await list('paid'))).toEqual([fullyPaid.id]);
  expect(ids(await list('draft'))).toEqual([draft.id]);
  expect(ids(await list('void'))).toEqual([voided.id]);
  expect(ids(await list('unpaid'))).toEqual([draft.id, yesterday.id, tomorrow.id, undated.id]);
  const snapshot = await request(app).get('/api/invoices/customer-payment/matching').query({ customerId: buyer.id, filter: 'outstanding_ar' });
  expect(snapshot.status).toBe(200);
  expect(snapshot.body.data).toHaveLength(6);
  expect(snapshot.body.data).toEqual(expect.arrayContaining([{ invoiceId: credit.id, remainingCents: 8000, currency: 'USD' }, { invoiceId: partial.id, remainingCents: 7000, currency: 'USD' }, { invoiceId: imported.id, remainingCents: 4000, currency: 'USD' }]));
  const newlyMatching = await issue(4);
  expect(snapshot.body.data.some((entry: { invoiceId: string }) => entry.invoiceId === newlyMatching.id)).toBe(false);
  const selected = [partial.id, credit.id];
  const expectedRemainingCents = { [partial.id]: 7000, [credit.id]: 8000 };
  const reviewed = { ...previewInput(selected), expectedCustomerId: buyer.id };
  const plan = await previewCustomerPayment(reviewed);
  await settle(credit.id, 8000);
  await expect(recordCustomerPayment({ ...recordInput(selected), expectedCustomerId: buyer.id, requireExactSelection: true, expectedRemainingCents, expectedAllocations: plan.allocations }))
    .rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_STALE' });
  const mixedWithPaidInvoice = [imported.id, credit.id];
  await expect(previewCustomerPayment({ ...previewInput(mixedWithPaidInvoice), expectedCustomerId: buyer.id }))
    .rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_STALE' });
  await expect(recordCustomerPayment({ ...recordInput(mixedWithPaidInvoice), expectedCustomerId: buyer.id }))
    .rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_STALE' });
  await expect(previewCustomerPayment({ ...previewInput([partial.id, (await nativeInvoice()).invoice.id]), expectedCustomerId: buyer.id }))
    .rejects.toMatchObject({ code: 'CUSTOMER_MISMATCH' });
  await expect(previewCustomerPayment({ ...reviewed, organizationId: randomUUID() })).rejects.toMatchObject({ code: 'INVOICE_NOT_FOUND' });
  const fresh = await previewCustomerPayment({ ...reviewed, invoiceIds: [partial.id], amountCents: 7000 });
  await db.update(invoices).set({ currency: 'CAD' }).where(eq(invoices.id, partial.id));
  await expect(recordCustomerPayment({ ...recordInput([partial.id]), expectedCustomerId: buyer.id, amountCents: 7000,
    expectedCurrency: 'USD', requireExactSelection: true, expectedRemainingCents: { [partial.id]: 7000 }, expectedAllocations: fresh.allocations }))
    .rejects.toMatchObject({ code: 'PAYMENT_CURRENCY_MISMATCH' });
  await db.update(invoices).set({ currency: 'USD' }).where(eq(invoices.id, partial.id));
  const recorded = await request(app).post('/api/invoices/customer-payment').set('Idempotency-Key', randomUUID()).send({
    ...reviewed, invoiceIds: [partial.id], amountCents: 7000, method: 'check', requireExactSelection: true, expectedCurrency: 'USD',
    expectedRemainingCents: { [partial.id]: 7000 }, expectedAllocations: fresh.allocations,
  });
  expect(recorded.status).toBe(200);
  const refreshed = await header();
  expect(refreshed).toMatchObject({ outstandingArCents: 44000, overdueArCents: 14000 });
  expect((await list('overdue')).body.customerReceivableTotals[0].remainingCents).toBe(refreshed.overdueArCents);
  expect((await list('outstanding_ar')).body.customerReceivableTotals[0].remainingCents).toBe(refreshed.outstandingArCents);
});

test('mixed native and approved imported A/R preserve one PH receipt with separate QuickBooks Payments', async () => {
  const [buyer] = await db.insert(customers).values({ organizationId: org, companyName: 'Synthetic mixed tender', externalAccountingId: 'qb-buyer' }).returning();
  const dueDate = new Date('2020-01-01T12:00:00Z');
  const [native, imported] = await db.insert(invoices).values([
    { organizationId: org, customerId: buyer.id, invoiceNumber: 1_600_000_001, createdByUserId: actor, status: 'billed', total: '6248.17', totalCents: 624817,
      balanceDue: '6248.17', accountingApprovedAt: new Date(), accountingApprovedVersion: 1, dueDate },
    { organizationId: org, customerId: buyer.id, invoiceNumber: 1_600_000_002, createdByUserId: actor, status: 'billed', total: '72.00', totalCents: 7200,
      balanceDue: '72.00', qbInvoiceId: 'qb-import', externalAccountingId: 'qb-import', importSource: 'quickbooks', historicalArState: 'historical_open_ar_reconciled',
      historicalArSourceBalanceCents: 7200, historicalArApprovedAt: new Date(), historicalArApprovedByUserId: actor, dueDate,
      historicalArApprovalEvidence: { sourceInvoiceId: 'qb-import', sourceCustomerId: 'qb-buyer', sourceCompanyId: 'synthetic-realm', customerId: buyer.id,
        sourceStatus: 'open', sourceDate: '2020-01-01', paymentEvidence: 'quickbooks_invoice_balance', originalCents: 7200, remainingCents: 7200 } },
  ]).returning();
  const { getCustomerStatement } = await import('../services/customerStatement.service');
  const statement = () => getCustomerStatement({ organizationId: org, customerId: buyer.id });
  expect((await statement()).openItems.map(item => item.remainingCents).sort()).toEqual([624817, 7200]);
  const invoiceIds = [native.id, imported.id];
  const amounts = { [native.id]: 624817, [imported.id]: 7200 };
  const selected = { ...previewInput(invoiceIds), expectedCustomerId: buyer.id, amountCents: 632017 };
  const preview = await previewCustomerPayment(selected);
  expect(preview).toMatchObject({ selectedCount: 2, eligibleCount: 2, totalOutstandingCents: 632017 });
  const tender = { ...recordInput(invoiceIds), ...selected, requireExactSelection: true, expectedCurrency: 'USD',
    expectedRemainingCents: amounts, expectedAllocations: preview.allocations };
  const result = await recordCustomerPayment(tender);
  expect(result).toMatchObject({ appliedAmountCents: 632017, changeDueCents: 0, reused: false });
  expect(result.payments.map(payment => payment.customerPaymentBatchId)).toEqual([result.batch.id, result.batch.id]);
  expect(result.payments.map(payment => payment.amountCents).sort()).toEqual([624817, 7200]);
  const [connection] = await db.insert(oauthConnections).values({ organizationId: org, provider: 'quickbooks', companyId: 'synthetic-realm',
    accessToken: 'synthetic-token', refreshToken: 'synthetic-refresh', expiresAt: new Date(Date.now() + 3600000) }).returning();
  const { getQuickBooksSyncQueueCountsForOrg, listQuickBooksSyncQueueItemsForOrg } = await import('../services/quickbooksSyncQueueWorker');
  const queuedBeforeMapping = await listQuickBooksSyncQueueItemsForOrg({ organizationId: org, page: 1, pageSize: 100, view: 'queued' });
  expect(queuedBeforeMapping.items.filter(item => result.payments.some(payment => payment.id === item.id))).toHaveLength(1);
  await db.update(invoices).set({ qbInvoiceId: 'qb-native' }).where(eq(invoices.id, native.id));
  const counts = await getQuickBooksSyncQueueCountsForOrg({ organizationId: org });
  expect(counts.payments.pending).toBeGreaterThanOrEqual(2);
  const queue = await listQuickBooksSyncQueueItemsForOrg({ organizationId: org, page: 1, pageSize: 100, view: 'queued' });
  expect(queue.items.map(item => item.id)).toEqual(expect.arrayContaining(result.payments.map(payment => payment.id)));
  expect(await recordCustomerPayment(tender)).toMatchObject({ reused: true, batch: { id: result.batch.id } });
  expect((await statement()).openItems).toHaveLength(0);
  const header = await request(app).get('/api/invoices').query({ customerId: buyer.id, customerInvoiceFilter: 'overdue' });
  expect(header.body.pagination.totalCount).toBe(0);

  const { quickBooksCredentialManager } = await import('../services/quickbooksCredentialManager');
  const qb = await import('../quickbooksService');
  const env = { QUICKBOOKS_CLIENT_ID: 'synthetic-client', QUICKBOOKS_CLIENT_SECRET: 'synthetic-secret',
    QUICKBOOKS_REDIRECT_URI: 'https://example.test/callback', QUICKBOOKS_ENVIRONMENT: 'sandbox' };
  const savedEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const token = jest.spyOn(quickBooksCredentialManager, 'getValidAccessToken').mockResolvedValue('synthetic-token');
  const success = jest.spyOn(quickBooksCredentialManager, 'recordSuccessfulRequest').mockResolvedValue(undefined);
  const originalFetch = global.fetch;
  const sent: Array<{ method: string; path: string; requestId: string | null }> = [];
  let posted: Record<string, any> | null = null;
  global.fetch = jest.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://sandbox-quickbooks.api.intuit.com');
    const path = url.pathname.replace('/v3/company/synthetic-realm', '');
    const method = init?.method || 'GET';
    sent.push({ method, path, requestId: url.searchParams.get('requestid') });
    const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
    if (path === '/query' && url.searchParams.get('query')?.startsWith('SELECT * FROM Invoice WHERE')) {
      return json({ QueryResponse: { Invoice: [{ Id: 'qb-native', CustomerRef: { value: 'qb-buyer' }, Balance: 6248.17 },
        { Id: 'qb-import', CustomerRef: { value: 'qb-buyer' }, Balance: 72 }] } });
    }
    if (path === '/query') return json({ QueryResponse: { Payment: posted && (url.searchParams.get('query') ?? '').includes(posted.PaymentRefNum) ? [posted] : [] } });
    if (path === '/invoice/qb-native' || path === '/invoice/qb-import') return json({ Invoice: {
      Id: path.split('/').at(-1), CustomerRef: { value: 'qb-buyer' }, Balance: path.endsWith('import') ? 72 : 6248.17,
    } });
    if (method === 'POST' && path === '/payment') {
      posted = { ...JSON.parse(String(init?.body)), Id: `qb-mixed-${sent.length}`, UnappliedAmt: 0 };
      throw new Error('Synthetic lost response after QuickBooks accepted the payment');
    }
    if (path === '/payment/qb-mixed-payment' && method === 'GET') return json({ Payment: posted });
    throw new Error(`Unexpected mocked provider request ${method} ${path}`);
  }) as typeof fetch;
  try {
    await expect(qb.syncSingleInvoiceToQuickBooksForOrganization(org, imported.id)).rejects.toMatchObject({ code: 'IMPORTED_INVOICE_QB_SYNC_BLOCKED' });
    for (const payment of result.payments) {
      await expect(qb.syncSinglePaymentToQuickBooksForOrganization(org, payment.id)).rejects.toThrow();
      await expect(qb.syncSinglePaymentToQuickBooksForOrganization(org, payment.id)).resolves.toHaveProperty('qbPaymentId');
    }
    expect(sent.filter(entry => entry.method === 'POST')).toEqual(Array.from({ length: 2 }, () =>
      ({ method: 'POST', path: '/payment', requestId: expect.stringMatching(/^ph-pay-/) })));
    const saved = (await financialRows()).payments.filter(payment => payment.customerPaymentBatchId === result.batch.id);
    expect(saved.every(payment => payment.syncStatus === 'synced' && payment.quickbooksPaymentReference?.startsWith('PMT-'))).toBe(true);
    expect(new Set(saved.map(payment => payment.externalAccountingId)).size).toBe(2);
    expect((await statement()).openItems).toHaveLength(0);
  } finally {
    global.fetch = originalFetch; token.mockRestore(); success.mockRestore();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await db.delete(oauthConnections).where(eq(oauthConnections.id, connection.id));
  }
});

test('native-free CSV collections use the cutover balance through partial payment, concurrency, void, and grouped settlement', async () => {
  const [buyer] = await db.insert(customers).values({ organizationId: org, companyName: 'Synthetic CSV buyer' }).returning();
  const seeded = await db.insert(invoices).values([20000, 3000].map((balance, index) => ({
    organizationId: org, customerId: buyer.id, invoiceNumber: 1_600_000_020 + index, createdByUserId: actor, status: 'billed' as const,
    total: '1000.00', totalCents: 100000, balanceDue: (balance / 100).toFixed(2), importSource: 'csv', externalAccountingId: `csv-${index}`,
    historicalArState: 'historical_open_ar_reconciled' as const, historicalArSourceBalanceCents: balance,
    historicalArApprovedAt: new Date(), historicalArApprovedByUserId: actor,
    historicalArApprovalEvidence: { sourceInvoiceId: `csv-${index}`, customerId: buyer.id, sourceDate: '2020-01-01', sourceStatus: 'open',
      paymentEvidence: 'verified_legacy_ledger', originalCents: 100000, remainingCents: balance },
  }))).returning();
  const [first, second] = seeded;
  expect(first).toMatchObject({ qbInvoiceId: null, orderId: null });
  const { recordManualPaymentCanonical, voidManualPaymentCanonical, computeInvoiceFinancialState } = await import('../invoicesService');
  const pay = (amount: number) => recordManualPaymentCanonical({ organizationId: org, invoiceId: first.id, userId: actor,
    idempotencyKey: randomUUID(), amount, method: 'check' });
  const read = async () => (await db.select().from(invoices).where(eq(invoices.id, first.id)))[0];
  await pay(75);
  expect(await read()).toMatchObject({ totalCents: 100000, historicalArSourceBalanceCents: 20000, balanceDue: '125.00', amountPaid: '75.00' });
  const results = await Promise.allSettled([pay(100), pay(100)]);
  expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  const authorized = results.find(result => result.status === 'fulfilled');
  if (!authorized) throw new Error('Expected one synthetic payment');
  expect((await read()).balanceDue).toBe('25.00');
  await expect(pay(26)).rejects.toMatchObject({ code: 'OVERPAYMENT_NOT_ALLOWED' });
  await voidManualPaymentCanonical({ organizationId: org, invoiceId: first.id, paymentId: authorized.value.id, userId: actor });
  expect((await read()).balanceDue).toBe('125.00');
  const { issueCustomerCredit, applyCustomerCredit, reverseCustomerCreditApplication } = await import('../services/billing/customerAccountCreditOperations');
  const credit = { organizationId: org, customerId: buyer.id, actorUserId: actor, amountCents: 500 };
  await issueCustomerCredit({ ...credit, idempotencyKey: randomUUID(), reason: 'Synthetic credit' });
  const applied = await applyCustomerCredit({ ...credit, invoiceIds: [first.id], allocationMode: 'oldest_first', idempotencyKey: randomUUID(), appliedAt: new Date() });
  expect((await read()).balanceDue).toBe('120.00');
  const application = applied.applications?.[0];
  if (!application) throw new Error('Expected a customer credit application');
  await reverseCustomerCreditApplication({ ...credit, applicationId: application.id, reason: 'Synthetic reversal' });
  expect((await read()).balanceDue).toBe('125.00');
  expect(computeInvoiceFinancialState(first, [{ status: 'succeeded', amountCents: 7500 }, { status: 'refunded', amountCents: 2500 }, { status: 'succeeded', amountCents: 500, provider: 'customer_credit' }]).amountDueCents).toBe(14500);
  const tenderIds = [first.id, second.id];
  const request = { ...recordInput(tenderIds), expectedCustomerId: buyer.id, amountCents: 15500 };
  const preview = await previewCustomerPayment(request);
  const result = await recordCustomerPayment({ ...request, requireExactSelection: true, expectedCurrency: 'USD',
    expectedRemainingCents: { [first.id]: 12500, [second.id]: 3000 }, expectedAllocations: preview.allocations });
  expect(result).toMatchObject({ appliedAmountCents: 15500, changeDueCents: 0 });
  expect(result.payments.every(payment => payment.syncStatus === 'skipped')).toBe(true);
  expect(await read()).toMatchObject({ status: 'paid', balanceDue: '0.00', totalCents: 100000, historicalArSourceBalanceCents: 20000 });
});
async function expectBlocked(a:any,b:any,code:string){
 const before=await financialRows(),ids=[a.invoice.id,b.invoice.id];
 await expect(previewCustomerPayment(previewInput(ids))).rejects.toMatchObject({code,blockedInvoice:{invoiceId:b.invoice.id,invoiceNumber:b.invoice.invoiceNumber}});
 await expect(recordCustomerPayment(recordInput(ids))).rejects.toMatchObject({code});expect(await financialRows()).toEqual(before);
}
test('three ordinary valid invoices preview with ledger balances and the existing manual allocation operation',async()=>{
 const selected=await Promise.all([nativeInvoice(),nativeInvoice(),nativeInvoice()]);const ids=selected.map(x=>x.invoice.id),before=await financialRows();
 const p=await previewCustomerPayment(previewInput(ids));expect(p).toMatchObject({eligibleCount:3,totalOutstandingCents:30000,appliedAmountCents:15000});expect(await financialRows()).toEqual(before);
 const key=randomUUID();const paid=await recordCustomerPayment(recordInput(ids,{amountCents:12000,idempotencyKey:key}));expect(paid.payments.map(x=>x.amountCents).sort((a,b)=>a-b)).toEqual([2000,10000]);
 const replay=await recordCustomerPayment(recordInput(ids,{amountCents:12000,idempotencyKey:key}));expect(replay.reused).toBe(true);expect(replay.batch.id).toBe(paid.batch.id);
});
test('valid plus a genuinely missing linked Order fails closed with the affected tenant Invoice',async()=>{
 const a=await nativeInvoice(),b=await nativeInvoice();
 // Fixture-only legacy corruption: FK checks are suspended solely inside this
 // verified disposable PG transaction, then automatically restored at commit.
 await db.transaction(async tx=>{await tx.execute(sql`SET LOCAL session_replication_role = replica`);await tx.update(invoices).set({orderId:randomUUID()}).where(eq(invoices.id,b.invoice.id));});
 await expectBlocked(a,b,'ORDER_NOT_FOUND');
});
test('foreign-organization Order relationship cannot be verified and exposes no foreign Order details',async()=>{
 const a=await nativeInvoice(),b=await nativeInvoice(),suffix=randomUUID();const foreign=(await db.insert(organizations).values({name:'Synthetic foreign tenant',slug:'foreign-'+suffix}).returning())[0];
 try{await db.update(orders).set({organizationId:foreign.id}).where(eq(orders.id,b.order.id));await expectBlocked(a,b,'ORDER_NOT_FOUND');}
 finally{await db.update(orders).set({organizationId:org}).where(eq(orders.id,b.order.id));await db.delete(organizations).where(eq(organizations.id,foreign.id));}
});
test('native standalone customer invoices use existing Invoice authority without a fabricated Order',async()=>{
 const a=await nativeInvoice(),b=await nativeInvoice();await db.update(invoices).set({orderId:null}).where(eq(invoices.id,b.invoice.id));
 const p=await previewCustomerPayment(previewInput([a.invoice.id,b.invoice.id]));expect(p).toMatchObject({eligibleCount:2,totalOutstandingCents:20000});
});
test.each(['quickbooks','historical'])('%s imported accounting authority blocks the entire selection before writes',async kind=>{
 const a=await nativeInvoice(),b=await nativeInvoice();await db.update(invoices).set(kind==='quickbooks'?{importSource:'quickbooks'}:{isHistorical:true}).where(eq(invoices.id,b.invoice.id));await expectBlocked(a,b,'IMPORTED_AR_PAYMENT_REVIEW_REQUIRED');
});
test('Contact-owned invoice cannot silently enter a Customer batch',async()=>{
 const a=await nativeInvoice(),b=await nativeInvoice(),contact=(await db.insert(customerContacts).values({organizationId:org,firstName:'Synthetic',lastName:'Contact',email:randomUUID()+'@example.test'}).returning())[0];
 await db.update(invoices).set({customerId:null,contactId:contact.id}).where(eq(invoices.id,b.invoice.id));await expectBlocked(a,b,'CONTACT_INVOICE_CUSTOMER_PAYMENT_UNSUPPORTED');
});
test('invoice/Order Customer mismatch blocks all allocations even if the list projected the Order customer',async()=>{
 const a=await nativeInvoice(),b=await nativeInvoice(),other=(await db.insert(customers).values({organizationId:org,companyName:'Synthetic second customer'}).returning())[0];
 await db.update(orders).set({customerId:other.id}).where(eq(orders.id,b.order.id));await expectBlocked(a,b,'BILLING_OWNERSHIP_REVIEW_REQUIRED');
});
test('mixed Customers fail before paid exclusions or allocation',async()=>{
 const a=await nativeInvoice(),b=await nativeInvoice(),other=(await db.insert(customers).values({organizationId:org,companyName:'Synthetic mixed customer'}).returning())[0];
 await db.update(orders).set({customerId:other.id}).where(eq(orders.id,b.order.id));await db.update(invoices).set({customerId:other.id}).where(eq(invoices.id,b.invoice.id));const before=await financialRows();
 await expect(previewCustomerPayment(previewInput([a.invoice.id,b.invoice.id]))).rejects.toMatchObject({code:'CUSTOMER_MISMATCH'});await expect(recordCustomerPayment(recordInput([a.invoice.id,b.invoice.id]))).rejects.toMatchObject({code:'CUSTOMER_MISMATCH'});expect(await financialRows()).toEqual(before);
});
test.each(['paid','void','cancelled-order'])('%s eligibility is explicitly reported; strict grouped provider validation cannot charge a smaller selection',async kind=>{
 const a=await nativeInvoice(),b=await nativeInvoice();
 if(kind==='paid')await db.insert(payments).values({organizationId:org,invoiceId:b.invoice.id,provider:'manual',status:'succeeded',method:'check',amount:'100',amountCents:10000});
 if(kind==='void')await db.update(invoices).set({status:'void'}).where(eq(invoices.id,b.invoice.id));
 if(kind==='cancelled-order')await db.update(orders).set({status:'canceled',state:'canceled'}).where(eq(orders.id,b.order.id));
 if(kind!=='paid'){await expectBlocked(a,b,kind==='void'?'INVOICE_NOT_PAYABLE':'ORDER_CANCELLED');return;}
 const before=await financialRows(),p=await previewCustomerPayment(previewInput([a.invoice.id,b.invoice.id]));expect(p).toMatchObject({selectedCount:2,eligibleCount:1,excludedCount:1,totalOutstandingCents:10000});expect(p.excludedInvoices[0]).toMatchObject({invoiceId:b.invoice.id});expect(await financialRows()).toEqual(before);
 const {prepareFullBalanceStripePayment}=await import('../services/billing/groupedStripePaymentOperations');await expect(prepareFullBalanceStripePayment(org,[a.invoice.id,b.invoice.id])).rejects.toThrow('Select only eligible invoices');expect(await financialRows()).toEqual(before);
});
test('a foreign tenant Invoice reveals only the submitted ID, never its number or owner',async()=>{
 const a=await nativeInvoice(),suffix=randomUUID(),foreign=(await db.insert(organizations).values({name:'Synthetic private organization',slug:'foreign-invoice-'+suffix}).returning())[0];
 const foreignCustomer=(await db.insert(customers).values({organizationId:foreign.id,companyName:'Synthetic private billing owner'}).returning())[0];
 const foreignNumber=987654321;const other=(await db.insert(invoices).values({organizationId:foreign.id,customerId:foreignCustomer.id,invoiceNumber:foreignNumber,createdByUserId:actor,totalCents:10000,total:'100',status:'billed'}).returning())[0];
 try{
  const before=await financialRows();const response=await request(app).post('/api/invoices/customer-payment/preview').send(previewInput([a.invoice.id,other.id]));expect(response.status).toBe(404);expect(response.body).toMatchObject({code:'INVOICE_NOT_FOUND',blockedInvoice:{invoiceId:other.id,invoiceNumber:null}});expect(JSON.stringify(response.body)).not.toContain(String(foreignNumber));expect(JSON.stringify(response.body)).not.toContain(foreign.id);expect(await financialRows()).toEqual(before);
 }finally{await db.delete(invoices).where(eq(invoices.id,other.id));await db.delete(customers).where(eq(customers.id,foreignCustomer.id));await db.delete(organizations).where(eq(organizations.id,foreign.id));}
});

test('stale custom balances reject atomically while ordinary staff tendering still recomputes under existing locks',async()=>{
 const a=await nativeInvoice(),b=await nativeInvoice(),ids=[a.invoice.id,b.invoice.id];const before=await previewCustomerPayment(previewInput(ids));
 await recordCustomerPayment(recordInput([a.invoice.id],{amountCents:2000}));const snapshot=await financialRows();
 await expect(recordCustomerPayment(recordInput(ids,{allocationMode:'custom',customAllocations:[{invoiceId:a.invoice.id,amountCents:10000},{invoiceId:b.invoice.id,amountCents:5000}],expectedRemainingCents:Object.fromEntries(before.invoices.map(i=>[i.invoiceId,i.remainingCents]))}))).rejects.toMatchObject({code:'PAYMENT_ALLOCATION_STALE'});expect(await financialRows()).toEqual(snapshot);
 const result=await recordCustomerPayment(recordInput(ids,{amountCents:19000}));expect(result.appliedAmountCents).toBe(18000);expect(result.changeDueCents).toBe(1000);
});
test('concurrent settlements retain canonical serialization, exact totals and replay protection',async()=>{
 const a=await nativeInvoice(),b=await nativeInvoice(),ids=[a.invoice.id,b.invoice.id];
 const results=await Promise.all([recordCustomerPayment(recordInput(ids)),recordCustomerPayment(recordInput(ids))]);expect(results.reduce((sum,r)=>sum+r.appliedAmountCents,0)).toBe(20000);expect(results.reduce((sum,r)=>sum+r.changeDueCents,0)).toBe(10000);
 const saved=await db.select().from(payments).where(and(eq(payments.organizationId,org),sql`${payments.invoiceId} in (${a.invoice.id},${b.invoice.id})`));expect(saved.reduce((sum,p)=>sum+p.amountCents,0)).toBe(20000);
});

test('HTTP preview and submit adapters return actionable invoice-scoped errors, preserve batch selection and perform no writes',async()=>{
 const a=await nativeInvoice(),b=await nativeInvoice();await db.transaction(async tx=>{await tx.execute(sql`SET LOCAL session_replication_role = replica`);await tx.update(invoices).set({orderId:randomUUID()}).where(eq(invoices.id,b.invoice.id));});
 const before=await financialRows(),body=previewInput([a.invoice.id,b.invoice.id]);
 for(const path of ['/api/invoices/customer-payment/preview','/api/invoices/customer-payment','/api/invoices/customer-payment/stripe/runtime-config']){
  const response=await request(app).post(path).set('Idempotency-Key',randomUUID()).send({...body,method:'check'});expect(response.status).toBe(path==='/api/invoices/customer-payment'?404:409);expect(response.body).toMatchObject({code:'ORDER_NOT_FOUND',blockedInvoice:{invoiceId:b.invoice.id,invoiceNumber:b.invoice.invoiceNumber}});expect(response.body.error).toContain('linked Order could not be verified');expect(response.body.error).toContain('Remove this invoice');
 }
 expect(await financialRows()).toEqual(before);
});
test('HTTP preview uses the canonical two/three native Invoice loader and cannot mutate finances',async()=>{
 const selected=await Promise.all([nativeInvoice(),nativeInvoice(),nativeInvoice()]);const before=await financialRows();
 for(const count of [2,3]){const response=await request(app).post('/api/invoices/customer-payment/preview').send(previewInput(selected.slice(0,count).map(x=>x.invoice.id)));expect(response.status).toBe(200);expect(response.body.data).toMatchObject({eligibleCount:count,totalOutstandingCents:count*10000});}
 expect(await financialRows()).toEqual(before);
});

test('existing single-invoice manual payment accepts the same legitimate Order and retains its invoice-only ledger contract',async()=>{
 const a=await nativeInvoice();const {recordManualPaymentCanonical}=await import('../invoicesService');
 const payment=await recordManualPaymentCanonical({organizationId:org,invoiceId:a.invoice.id,userId:actor,amount:10,method:'check',source:'ui',idempotencyKey:randomUUID()});expect(payment).toMatchObject({invoiceId:a.invoice.id,amountCents:1000,customerPaymentBatchId:null});
 const [saved]=await db.select().from(invoices).where(eq(invoices.id,a.invoice.id));expect(saved.balanceDue).toBe('90.00');
});
test('an Invoice Customer cannot override an independently Contact-owned linked Order',async()=>{
 const a=await nativeInvoice(),b=await nativeInvoice(),contact=(await db.insert(customerContacts).values({organizationId:org,firstName:'Synthetic independent',lastName:'Owner',email:randomUUID()+'@example.test'}).returning())[0];await db.update(orders).set({customerId:null,contactId:contact.id}).where(eq(orders.id,b.order.id));await expectBlocked(a,b,'BILLING_OWNERSHIP_REVIEW_REQUIRED');
});
