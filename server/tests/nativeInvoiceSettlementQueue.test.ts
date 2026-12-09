import { beforeAll,beforeEach,expect,jest,test } from '@jest/globals';
import { StaffOperationRegistry } from '../operations';

const actor={organizationId:'shop-a',userId:'reviewer',organizationRole:'owner',permissions:[]};
const select=jest.fn<(...args:any[])=>any>();
const runner={select};
const record=jest.fn<(...args:any[])=>Promise<any>>(),apply=jest.fn<(...args:any[])=>Promise<any>>(),previewPayment=jest.fn<(...args:any[])=>Promise<any>>(),previewCredit=jest.fn<(...args:any[])=>Promise<any>>();
const cancel=jest.fn<(...args:any[])=>Promise<any>>(),resolve=jest.fn<(...args:any[])=>Promise<any>>(),review=jest.fn<(...args:any[])=>Promise<any>>();
jest.unstable_mockModule('../db',()=>({db:runner}));
jest.unstable_mockModule('../lib/invoiceBulkActionAuthority',()=>({invoiceBulkGrantsForActor:async(_org:string,_id:string,role:string)=>({payment:role==='owner'})}));
jest.unstable_mockModule('../services/billing/customerPaymentOperations',()=>({recordCustomerPayment:record,previewCustomerPayment:previewPayment}));
jest.unstable_mockModule('../services/billing/customerAccountCreditOperations',()=>({applyCustomerCredit:apply,previewCustomerCreditApplication:previewCredit}));
jest.unstable_mockModule('../services/emailQueueLifecycle.service',()=>({cancelEmailQueueJobs:cancel}));
jest.unstable_mockModule('../services/invoiceBulkEmailQueue.service',()=>({resolveInvoiceEmailDeliveryNeedsReview:resolve}));
jest.unstable_mockModule('../services/statusEmailReview',()=>({reviewStatusEmail:review}));
const registry=new StaffOperationRegistry();
const selection={invoiceIds:['inv'],amountCents:150,allocationMode:'oldest_first'};
const credit={...selection,customerId:'customer',requestKey:'receipt'};
const payment={...selection,expectedCustomerId:'customer',requestKey:'receipt',method:'cash'};
const job={id:'job',invoiceId:'inv',type:'invoice',recipient:'billing@example.test',status:'needs_review',metadata:{subject:'Reviewed subject',message:'Reviewed message'}};
beforeAll(async()=>{for(const op of Object.values(await import('../operations/invoiceSettlement')))registry.register(op);for(const op of Object.values(await import('../operations/invoiceQueue')))registry.register(op);});
beforeEach(()=>{jest.clearAllMocks();select.mockReset();});
function rows(data:any[]){const where=Object.assign(Promise.resolve(data),{orderBy:()=>Object.assign(Promise.resolve(data),{for:async()=>data})});return {from:()=>({where:()=>where})};}
test('credit and money received reach distinct native writes with server identity and confirmation transaction',async()=>{
  select.mockImplementation(()=>rows([{id:'inv'}]));
  await registry.execute('invoices.applyAccountCredit',actor,credit,runner as any);
  expect(apply).toHaveBeenCalledWith(expect.objectContaining({organizationId:'shop-a',actorUserId:'reviewer',customerId:'customer',idempotencyKey:'ui:receipt'}),runner);
  expect(record).not.toHaveBeenCalled();
  await registry.execute('invoices.recordCustomerPayment',actor,payment,runner as any);
  expect(record).toHaveBeenCalledWith(expect.objectContaining({method:'cash',organizationId:'shop-a',staffSelection:true,actorUserId:'reviewer'}),runner);
});
test('payment rejects a processor method, forged scope, unavailable ID or missing payment grant before writing',async()=>{
  select.mockImplementation(()=>rows([]));
  for(const fields of [{method:'credit_card'},{organizationId:'other'},{}])await expect(registry.execute('invoices.recordCustomerPayment',actor,{...payment,...fields},runner as any)).rejects.toThrow();
  await expect(registry.execute('invoices.recordCustomerPayment',{...actor,organizationRole:'staff'},payment,runner as any)).rejects.toThrow();
  expect(record).not.toHaveBeenCalled();
});
test('credit review uses live available credit and does not post',async()=>{
  select.mockReturnValueOnce(rows([{id:'inv'}])).mockReturnValueOnce(rows([])).mockReturnValueOnce(rows([{id:'inv'}])).mockReturnValueOnce(rows([]));
  previewCredit.mockResolvedValueOnce({availableCents:500,allocations:[{invoiceId:'inv',amountCents:150}]}).mockResolvedValueOnce({availableCents:400,allocations:[{invoiceId:'inv',amountCents:150}]});
  const first=await registry.preview('invoices.applyAccountCredit',actor,credit);const second=await registry.preview('invoices.applyAccountCredit',actor,credit);
  expect(first.preview.details.availableCents).toBe(500);expect(first.revision).not.toBe(second.revision);expect(apply).not.toHaveBeenCalled();
});
test('resolution review binds recipient and content, refuses status jobs and does not enqueue',async()=>{
  select.mockImplementation(()=>rows([job]));const input={jobId:'job',retryThroughQueue:true};
  const first=await registry.preview('invoices.resolveEmailJob',actor,input);
  select.mockImplementation(()=>rows([{...job,recipient:'changed@example.test'}]));
  expect((await registry.preview('invoices.resolveEmailJob',actor,input)).revision).not.toBe(first.revision);
  select.mockImplementation(()=>rows([{...job,type:'order_status'}]));await expect(registry.execute('invoices.resolveEmailJob',actor,input,runner as any)).rejects.toThrow();expect(resolve).not.toHaveBeenCalled();
});
test('cancel fails closed on a partial or cross-tenant selection',async()=>{select.mockImplementation(()=>rows([job]));await expect(registry.execute('invoices.cancelEmailJobs',actor,{jobIds:['job','unavailable']},runner as any)).rejects.toThrow('unavailable');expect(cancel).not.toHaveBeenCalled();});
