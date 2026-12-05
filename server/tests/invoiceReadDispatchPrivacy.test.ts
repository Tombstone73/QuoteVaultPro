import express from 'express';
import request from 'supertest';
import { expect, jest, test } from '@jest/globals';
import { staffOperationsFor } from '../operations';

const secret = 'SENTINEL_PRIVATE_';
const payment = { id: 'payment-1', status: 'succeeded', method: 'cash', amountCents: 125,
  epsPtk: secret+'PTK', epsHostedPaymentUrl: secret+'URL', providerIdempotencyKey: secret+'KEY', metadata: { token: secret+'TOKEN' } };
const relations = { invoice: { id: 'invoice-1', organizationId: 'org', importSource: 'quickbooks', invoiceNumber: 42, totalCents: 900, privateField: secret+'INVOICE' },
  payments: [payment], billingParty: { name: 'Acme', privateField: secret+'PARTY' }, customerContext: { invoice: { token: secret+'CONTEXT' } },
  lineItems: [{ id: 'line-1', description: 'Vinyl', snapshot: { key: secret+'SNAPSHOT' } }] };
const queue = { items: [{id:'job-1', invoiceId:'invoice-1', status:'needs_review', deliveryType:'invoice', recipientEmail:'billing@example.test',
  failureReason:secret+'RAW_PROVIDER_FAILURE', providerMessageId:secret+'PROVIDER_ID', metadata:{ subject:secret+'SUBJECT', body:secret+'BODY', other:{token:secret+'META'} }},
  {id:'job-2', statusOrderId:'order-2', deliveryType:'order_status', status:'failed', metadata:{orderNumber:'101',statusLabel:'Ready',kind:'customer_email',statusDeliveryReview:{entries:[{outcome:'confirmed_not_sent',gmailMessageId:secret+'GMAIL_ID',evidence:secret+'EVIDENCE'}]}}},
  {id:'job-3', statusOrderId:'order-3', deliveryType:'order_status', status:'sent', recipientEmail:secret+'PORTAL_RECIPIENT', metadata:{kind:'customer_portal'}}],
  pagination:{page:1,pageSize:25,totalCount:3,totalPages:1},counts:{active:0,failed:1,needsReview:1} };

jest.unstable_mockModule('../db',()=>({db:{},pool:{},hasPageCountStatusColumn:()=>false,hasQuoteAttachmentPagesTable:()=>false,probeDatabaseSchema:jest.fn()}));
const invoices = await import('../invoicesService');
jest.unstable_mockModule('../invoicesService',()=>({...invoices, getInvoiceWithRelations:async()=>relations,getInvoiceSendStatus:async()=>({})}));
const queueService = await import('../services/invoiceBulkEmailQueue.service');
jest.unstable_mockModule('../services/invoiceBulkEmailQueue.service',()=>({...queueService,listInvoiceEmailDeliveryJobs:async()=>queue}));
const { storage } = await import('../storage');
const audit = jest.spyOn(storage,'createAuditLog').mockResolvedValue(undefined as never);
const { registerMvpInvoicingRoutes } = await import('../routes/mvpInvoicing.routes');
const app = express();
const actor = {organizationId:'org',userId:'u',organizationRole:'owner',permissions:[]};
const auth = (req:any,_res:any,next:any)=>{req.user={id:'u'};req.organizationId='org';req.orgRole='owner';next();};
await registerMvpInvoicingRoutes(app,{isAuthenticated:auth,tenantContext:auth});
const registry = staffOperationsFor(app);

test('dispatch is read-only and projects display cells; the native browser keeps the detailed payment and normalization audit',async()=>{
  const native = (await request(app).get('/api/invoices/invoice-1').expect(200)).body.data;
  expect(native.payments).toEqual([payment]);
  expect(audit).toHaveBeenCalledWith('org',expect.objectContaining({entityId:'invoice-1',actionType:'quickbooks_invoice_detail_normalized'}));
  audit.mockClear();
  for(let n=0;n<2;n++){
    const result=await registry.readWithReceipt('invoices.detail',actor,{invoiceId:'invoice-1'});
    expect(result.data).toMatchObject({invoice:{id:native.invoice.id,displayStatus:native.invoice.displayStatus},billingParty:{name:'Acme'},lineItems:[{id:'line-1',description:'Vinyl'}],payments:[{id:payment.id,amountCents:payment.amountCents,method:'cash'}]});
    expect(JSON.stringify(result)).not.toContain(secret);
  }
  expect(audit).not.toHaveBeenCalled();
});

test('native queue retains review payloads; dispatch preserves selection, displayed outcome and available actions only',async()=>{
  const native=(await request(app).get('/api/invoices/email-queue').expect(200)).body.data;
  expect(native).toEqual(queue);
  const result=await registry.readWithReceipt('invoices.emailQueue',actor,{});
  expect(result.data).toMatchObject({pagination:native.pagination,counts:native.counts,items:[
    {id:native.items[0].id,invoiceId:'invoice-1',recipientEmail:native.items[0].recipientEmail,actions:{cancel:true,reviewInvoiceEmail:true,openInvoice:true,reviewStatusEmail:false}},
    {id:'job-2',statusOrderId:'order-2',orderNumber:'101',statusLabel:'Ready',reviewOutcome:'confirmed_not_sent',actions:{reviewStatusEmail:true,cancel:false}},
    {id:'job-3',recipientLabel:'Customer portal',recipientEmail:null,actions:{reviewStatusEmail:false}},
  ]});
  expect(JSON.stringify(result)).not.toContain(secret);
});
